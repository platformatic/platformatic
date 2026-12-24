# Dynamic Workers

A fixed worker count has to cover both quiet periods and busy ones. Too few workers leave requests waiting as traffic grows; keeping enough workers for peak traffic uses memory even when most of them are idle. Dynamic scaling adjusts the worker count of each application inside a WATT as its load changes.

To decide when another worker would help, the scaler needs to understand where the application is running out of capacity. For Node.js, two useful signals are event loop utilization (ELU) and JavaScript heap usage.

## Why event loop utilization matters

We’ll start with a quick review of some Node.js and JavaScript basics. The heart of Node.js is the event loop, which runs JavaScript callbacks one at a time on a single thread. It cycles through different phases, picking up ready callbacks and running them in order.

A typical HTTP request shows how this works. When a request comes in, the event loop runs the handler callback, which parses data, checks the input, and runs business logic. This part is synchronous, so nothing else can happen in the loop at the same time. If the handler needs to access a database or call an external API, Node.js hands off that work to the operating system or a background thread pool, and the event loop moves on to other callbacks. When the I/O finishes, a new callback is added to the queue, and the event loop picks it up later to finish processing, like reading the database result and sending the response.

This design is what makes Node.js efficient. At any time, an app might have hundreds of requests in progress, but most are just waiting for I/O and not using the event loop. One thread can handle thousands of connections with little overhead, since there's no context switching or lock contention. This efficiency relies on the event loop having some idle time between callbacks.

As traffic grows, the synchronous parts of handling requests—like parsing bodies, serializing JSON, running business logic, or rendering server-side React—start to use up more of the idle time. While this code runs, nothing else can happen. Eventually, those idle gaps disappear.

[Event Loop Utilization (ELU)](https://nodesource.com/blog/event-loop-utilization-nodejs) measures this effect. It's a value from 0 to 1 that shows how much time the event loop spends running code versus being idle. An ELU of 0.5 means the loop is active half the time, while 0.9 means there's almost no idle time left.

<img src="./images/event-loop-latency-cliff.png" alt="Traffic rises steadily while ELU reaches 100% and average response time increases sharply at saturation." style="zoom:33%;" />



## Predictive scaling

Starting a worker takes time: it must load the application and initialize its dependencies before handling requests. During that time, the existing workers continue to carry the traffic. Waiting until average ELU exceeds the configured limit can leave them overloaded before the new worker is ready.

Predictive scaling accounts for this delay by tracking the application's load and how quickly it changes. It estimates the capacity needed when a new worker is expected to be ready, so a rising trend can trigger a scale-up while current ELU is still below the threshold. The underlying method is described in the [algorithm whitepaper](https://arxiv.org/abs/2604.19705).

<img src="./images/predictive-scaling-forecast.png" alt="A rising metric is currently below the threshold, but its projected trend crosses it before the forecast horizon H." style="zoom:33%;" />

In the chart, ELU has risen to 73%, still below the 75% threshold. The threshold-based scaler would not request another worker yet. But the dashed purple line shows that, if the trend continues, ELU will reach 78% by the forecast horizon, `H`, when extra capacity is expected to be ready.

That forecast lets predictive scaling request workers before the measured load crosses the limit. Starting them earlier gives them a chance to take traffic before the existing workers become overloaded and requests begin to queue.

The rest of this section explains how the algorithm builds this prediction.

**The core idea.** The algorithm takes per-worker metric values, combines them into a single number for the application, predicts where that number is heading, and converts the prediction back into a per-worker value to compare against the threshold. Each application has its own forecast and worker recommendation.

**Why predict on an aggregate?** Per-worker metrics change for two reasons: incoming traffic changes and the scaler's own actions. When another worker starts handling requests, ELU on the existing workers drops, even though traffic has not changed. Predicting directly from those readings could make the algorithm interpret this as falling demand and delay further scaling when it is still needed.

Combining ELU across the application's workers gives a more stable view of demand. Once traffic has redistributed, roughly the same work is spread across more workers. Their individual readings change, but the combined load is less affected by the change in worker count.

**Cleaning the data.** Runtime collects worker measurements approximately once per second. Missing readings and the temporary changes caused by starting workers need to be accounted for before those measurements can support a forecast.

Alignment places samples onto a common one-second time grid, interpolating between readings so that workers can be compared at the same points in time.

Imputation fills gaps by carrying a live worker's last valid measurement forward. A worker contributes only after its first measurement, and runtime lifecycle events determine when it has exited. Processing moves forward from the current state; late readings do not cause past predictions to be recomputed.

Redistribution accounts for the transition after a scale-up. New workers' measurements are included gradually as they take on traffic. At the same time, the algorithm compensates for the drop on existing workers as they shed load. This reduces the distortion caused by scaling while still allowing increases in demand to pass through.

**Predicting the trend.** The resulting aggregate enters Holt's double exponential smoothing. This maintains two values: the level, a smoothed estimate of the current load, and the trend, an estimate of how quickly it is changing. Each new measurement updates both. Smoothing reduces the effect of individual noisy readings while allowing sustained changes to shape the forecast.

**Asymmetric reaction.** The algorithm can respond differently to measurements above and below its forecast. By default, the load level responds faster to higher readings and more slowly to lower ones. Missing a sustained increase can leave workers overloaded; reacting too quickly to a brief drop can cause unnecessary scaling down and then back up. Separate settings control how quickly the level and trend adjust in each direction.

**The prediction horizon.** The horizon, `H`, determines how far ahead the algorithm looks. It follows observed worker startup times, so an application that takes longer to initialize is given more time to prepare for rising traffic. The estimate adapts as workers start. A small safety buffer extends the forecast beyond the estimated startup time, and fixed lower and upper bounds keep it within a useful range.

**Handling metric saturation.** ELU cannot exceed 100%. Once the workers' event loops are saturated, more traffic can arrive without the metric increasing. Normally, a flat measurement would make the estimated trend fade toward zero. During saturation, the algorithm preserves that trend, allowing it to continue requesting capacity even though ELU cannot show how much demand has grown.

**The scaling decision.** The forecast estimates the application's total load at the horizon. Dividing it by the approved worker target, including workers already requested, gives the expected load per worker. If that exceeds the threshold, the algorithm calculates a higher worker count, with margins to avoid reacting to small differences. If the trend is flat or falling and current load fits, it considers scaling down while keeping spare capacity. Recommendations remain subject to application limits, cooldowns, and the runtime controller's resource checks.

### Scaling cycle

The scaler runs a cycle every `processIntervalMs`, 10 seconds by default. Every cycle goes through the same steps for all the applications together. It decides how many workers each application gets, based on the configuration and on the load measured so far.

```mermaid
flowchart TD
    start([Cycle starts]) --> minimum["1. Start the missing workers of the applications<br/>below their minimum"]
    minimum --> targets["2. Calculate the target of every application:<br/>how many workers it needs"]
    targets --> down["3. Scale down every application<br/>with a target below its number of workers"]
    down --> wants{"4. Does any application have a target<br/>above its number of workers?"}
    wants -- No --> done([Cycle ends])
    wants -- Yes --> pick["Choose one application:<br/>highest priority, then highest relative increase"]
    pick --> canStart{"5. Can at least 1 more worker start?<br/>Total workers below total<br/>and enough available memory"}
    canStart -- Yes --> up["Add workers to it,<br/>at most maxScaleUpStep"]
    canStart -- No --> stopped{"6. Was a worker stopped<br/>in step 3?"}
    stopped -- Yes --> done
    stopped -- No --> lower{"Does an application with a lower priority<br/>have more workers than its minimum?"}
    lower -- Yes --> take["Stop workers of the applications<br/>with the lowest priority"]
    lower -- No --> done
    up --> done
    take --> done
```

**1. Minimum.** An application with fewer workers than its `minimum` gets the missing ones. This does not depend on the load, and it ignores the cooldowns, `total`, `maxMemory` and `maxScaleUpStep`.

**2. Targets.** For every application the scaler calculates its target: how many workers the application needs, so that the load of each worker stays below `eluThreshold`, and below `heapThresholdMb` if it is set. The target can differ from the current number of workers by more than one, in both directions, and it is always between `minimum` and `maximum`. The paragraphs above explain how the load is predicted.

The target does not change while a [cooldown](#cooldowns) of the application is active:

- It does not go up for `scaleUpAfterScaleUpMs` after the last scale-up of the application, and for `scaleUpAfterScaleDownMs` after its last scale-down.
- It does not go down for `scaleDownAfterScaleUpMs` after the last worker of the application started, for `scaleDownAfterScaleDownMs` after its last scale-down, and while a worker that was requested for it has not started yet.

Each application has its own cooldowns, so an application in a cooldown does not stop the others from scaling.

**3. Scale down.** Every application with a target below its number of workers is scaled down to the target. There is no step limit here: an application can lose several workers in one cycle, and many applications can scale down in the same cycle. An application with more workers than its `maximum` is scaled down to it, even during a cooldown.

**4. Choose who scales up.** Only one application scales up per cycle. It is chosen from the applications with a target above their number of workers, in this order:

1. The highest configured [`priority`](#application-priorities)
2. The highest relative increase, if the priorities are equal: `(target - workers) / workers`

For example, a target of 4 with 2 workers is an increase of 100%, and a target of 5 with 4 workers is an increase of 25%, so the first application is chosen. This works with the numbers of workers, so it does not matter whether ELU or heap raised the target.

If a new worker of the chosen application does not fit in the available memory and a new worker of another application with the same priority does, that application is chosen. Applications with a lower priority wait for the next cycles.

**5. Decide how many workers to add.** The chosen application gets the smallest of these numbers of workers:

- The workers it is missing: its target minus its number of workers.
- `maxScaleUpStep`, which is 1 by default.
- The free places under `total`: `total` minus the number of all workers, including the applications with a fixed number of workers.
- The workers that fit in the available memory, which is `maxMemory` minus the currently used memory. See [Global configuration](#global-configuration) for how the memory of a new worker is estimated.

If that is at least 1, the workers are started and the cycle ends.

**6. No worker can be added.** This happens when `total` is reached or there is not enough memory. If a worker was stopped in step 3, nothing else happens: the next cycle checks if that was enough. Otherwise workers are taken from the applications with a lower priority that have more workers than their `minimum`, starting from the lowest priority:

- If `total` is reached, as many workers are taken as the chosen application would get without `total`, so at most `maxScaleUpStep`.
- If there is not enough memory, 1 worker is taken, and only when at least 20 seconds have passed since the last worker stopped. Node.js can keep the memory of a stopped worker for several seconds, so the scaler waits for the real result before it stops another one.

The chosen application gets its workers in one of the next cycles, when the workers have really stopped and their memory is free. If there is no application to take workers from, nothing happens. See [Application priorities](#application-priorities) for all the rules.

For example, `total` is `8`, `api` has `priority: 10` and 2 workers, and `reports` has the default priority, `minimum: 2` and 6 workers. Both are busy, and `api` needs 4 workers:

| Cycle | Time | `api` | `reports` | What happens |
| --- | --- | --- | --- | --- |
| 1 | 0 s | 2 | 6 | `total` is reached, `reports` loses 1 worker |
| 2 | 10 s | 2 | 5 | `total` is not reached, `api` gets 1 worker |
| 3 | 20 s | 3 | 5 | `total` is reached again, `reports` loses 1 worker |
| 4 | 30 s | 3 | 4 | `total` is not reached, `api` gets 1 worker |

With the default settings `api` gets a new worker every 20 seconds. With `maxScaleUpStep: 2`, the first cycle takes 2 workers from `reports` and the second one gives 2 workers to `api`. If there is not enough memory, a worker is taken at most every third cycle, because of the 20 seconds between the stops.

The default is one extra worker per cycle. Starting workers can involve compilation, database connections, and memory allocation that compete with the other applications in the WATT. Increase `maxScaleUpStep` only when the workload and container have enough spare resources for several starts at once.

### Application priorities

By default all the applications are equally important. Set `priority` in the `workers` of an application to change it: a higher number is more important, the default is `0`, and many applications can share the same priority.

```ts config
import { createNodeConfig } from '@platformatic/node'
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  "workers": {
    "dynamic": true,
    "total": 8
  },
  "applications": [
    {
      "id": "api",
      "path": "./services/api",
      config: createNodeConfig({}),
      "workers": {
        "priority": 10
      }
    },
    {
      "id": "reports",
      "path": "./services/reports",
      config: createNodeConfig({}),
      "workers": {
        "minimum": 2
      }
    }
  ]
})
```

- The application with the highest priority always scales up first.
- If its new workers cannot start, because of `total` or the memory, workers are taken from the application with the lowest priority, even if that application is busy. An application never goes below its `minimum`.
- A cycle either starts workers or stops them for a higher priority, so the application with the higher priority scales up in one of the next cycles. Nothing is stopped for it in a cycle with a normal scale-down, because that might be enough.
- If `total` is reached, at most `maxScaleUpStep` workers are stopped per cycle.
- If there is not enough memory, one worker is stopped. Node.js can keep the memory of a stopped worker for several seconds, so another worker is not stopped for this reason until about 20 seconds after the last worker stopped.
- If several applications share the lowest priority, a worker is taken from the one that needs it the least: the one that wants the fewest workers compared to what it has.
- While an application waits for a worker, the ones with a lower priority do not scale up. An application that reached its `maximum` or is in its scale-up cooldown does not wait.
- Workers are never taken from applications with the same or a higher priority, or from applications with a fixed number of workers.
- Taking a worker ignores the cooldowns of the application that loses it. Its next scale-up or scale-down waits for `scaleUpAfterScaleDownMs` or `scaleDownAfterScaleDownMs` as after any other scale-down.

In the example, if `api` has 2 workers, `reports` has 6 and `api` needs one more, `reports` is scaled down to 5 workers, and `api` is scaled up to 3 in the next cycle. This is repeated while `api` needs more workers, until `reports` has 2 workers.

### Configuration

#### Global configuration

Enable predictive scaling by setting `dynamic` to `true` in the runtime-level `workers` object. This example scales on ELU; add `heapThresholdMb` when heap usage should also influence worker count. Durations are in milliseconds.

```ts config
import { createNodeConfig } from '@platformatic/node'
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  application: {
    config: createNodeConfig({})
  },
  "workers": {
    "dynamic": true,
    "minimum": 1,
    "maximum": 4,
    "total": 8,
    "eluThreshold": 0.8,
    "processIntervalMs": 10000,
    "maxScaleUpStep": 1
  }
})
```

Keep `workers` at the top level of `watt.config.ts`, including for single-application projects using the `application` shorthand. Start through WATT with `wattpm start`; a framework's own start command does not run the scaler.

| Setting | Default | Meaning |
| --- | --- | --- |
| `static` | `1` | Fixed worker count when dynamic scaling is disabled |
| `dynamic` | `false` | Enable automatic worker scaling |
| `minimum` | `1` | Minimum worker count for each dynamically scaled application. Applications also start with it unless they set [`initial`](#per-application-configuration) |
| `maximum` | `total` | Default maximum workers per application |
| `total` | `os.availableParallelism()` | Runtime-wide worker limit for load-driven scale-ups, including fixed applications |
| `maxMemory` | 90% of detected total memory, leaving at least 100 MB free | Memory usage limit, in bytes, used when considering scale-ups |

Memory usage and capacity come from cgroup files when available, otherwise from the host operating system. Inactive cached files do not count as used, because Linux drops them when it needs memory. On a host, the check therefore includes memory used outside this WATT. `maxMemory` is a scaling constraint; setting it does not impose an operating-system memory limit.

The predictive scaler always processes heap measurements, even without `heapThresholdMb`. It divides each application’s current smoothed heap level by its live worker count to estimate heap per additional worker. It then adds the memory that the process uses outside the heaps, divided equally between all the workers, because a worker takes more than its heap. The available memory (`maxMemory` minus current usage) limits how many workers can be added in a cycle. An application without a positive heap measurement waits for data; an application that cannot fit one additional worker does not block other applications with the same [priority](#application-priorities) that can. This check uses the current level, not a forecast or the target worker count. The result is an estimate, so allow headroom for startup and other memory usage.

`minimum` must not exceed `maximum` after application settings inherit the runtime defaults; conflicting bounds cause a configuration error. Neither bound is capped by `total`. Each scaling cycle checks the actual worker count. If it is below `minimum`, the scaler requests `minimum`; if it is above `maximum`, it requests `maximum`. These corrections override load predictions and bypass cooldowns, `total`, `maxMemory`, and `maxScaleUpStep`. A failed correction is retried on the next cycle.

Choose application minima and fixed counts that fit within `total` and the available memory. Provisioning the configured minimum is separate from the checks for load-driven scale-ups. A runtime can otherwise start above its intended budget.

On platforms without the required `reusePort` support, applications listening on a fixed port use one worker unless their capability configuration sets `server.portAssignment` to `perWorkerIncrement`. Ephemeral ports can use multiple workers.

#### Thresholds and decision timing

| Setting | Default | Meaning |
| --- | --- | --- |
| `eluThreshold` | `0.8` | Per-worker ELU capacity used to convert aggregate load into a worker count |
| `heapThresholdMb` | Not set | Per-worker heap capacity in MB, where 1 MB is 1,048,576 bytes. Enables an independent heap-based recommendation; heap is always measured for memory checks |
| `processIntervalMs` | `10000` | Time between processing runs. Samples arriving between runs are processed together |
| `maxScaleUpStep` | `1` | Maximum workers added to the selected application per run. Positive integer |
| `redistributionMs` | `10000` | Expected time for a new worker to absorb its share of traffic; controls how its contribution is introduced into the aggregate |

For example, an adjusted forecast requiring 2.08 workers does not pass a `0.1` scale-up margin by itself. Current overload can still justify rounding up. Scale-down uses the current smoothed load with additional headroom; it does not simply reverse the scale-up calculation.

#### Trend detecting

Holt smoothing maintains a load level and a trend. These parameters control how much new measurements change that state. Higher values respond more quickly but also follow noise more closely.

| Setting | Default | Applied when |
| --- | --- | --- |
| `alphaUp` | `0.2` | Updating the level when the measurement is above the one-step forecast |
| `alphaDown` | `0.1` | Updating the level when the measurement is at or below the one-step forecast |
| `betaUp` | `0.1` | Updating the trend when the measurement is above the one-step forecast |
| `betaDown` | `0.1` | Updating the trend when the measurement is at or below the one-step forecast |

The default level smoothing reacts more quickly to measurements above the forecast. ELU also has saturation handling: near 100% utilization, a flat measurement may mean that the event loop has reached its reporting limit, rather than that demand has stopped growing.

#### Cooldowns

Predictive scaling cooldowns apply independently to each application. They are enabled with the following defaults; set a duration to `0` to remove that particular delay. Processing intervals and pending-worker checks still apply.

| Setting | Default | What it delays |
| --- | --- | --- |
| `cooldowns.scaleUpAfterScaleUpMs` | `5000` | Another scale-up after the last approved scale-up |
| `cooldowns.scaleUpAfterScaleDownMs` | `5000` | A scale-up after the last approved scale-down |
| `cooldowns.scaleDownAfterScaleUpMs` | `30000` | A scale-down after the most recent worker start, including initial and replacement workers |
| `cooldowns.scaleDownAfterScaleDownMs` | `20000` | Another scale-down after the last approved scale-down |

#### Per-application configuration

In a multi-application runtime, set overrides in `applications[].workers`. Applications support `static`, `dynamic`, `initial`, `minimum`, `maximum`, `priority`, `eluThreshold`, and `heapThresholdMb`. All other worker settings are configured at the runtime level. Omitted values use the runtime-level settings, except `initial` and [`priority`](#application-priorities), which exist only for applications: `initial` defaults to `minimum`, and `priority` defaults to `0`.

An application inherits the runtime’s `dynamic` setting unless it explicitly overrides it. To keep an application at four workers, use `"workers": 4` or `"workers": { "static": 4, "dynamic": false }`. When dynamic scaling is enabled, the application starts with `initial` workers (default `minimum`), regardless of `static`. `initial` only sets the starting point: it is kept between `minimum` and `maximum`, and the scaler adjusts the count from there. Runtime-level `dynamic: true` enables the scaler; an application-level override alone does not enable it.

```ts config
import { createNodeConfig } from '@platformatic/node'
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  "workers": {
    "dynamic": true,
    "minimum": 1,
    "maximum": 4,
    "total": 8
  },
  "applications": [
    {
      "id": "api",
      "path": "./services/api",
      config: createNodeConfig({}),
      "workers": {
        "initial": 4,
        "minimum": 2,
        "maximum": 6,
        "eluThreshold": 0.7
      }
    },
    {
      "id": "jobs",
      "path": "./services/jobs",
      config: createNodeConfig({}),
      "workers": 1
    }
  ]
})
```

Here, `api` starts with four workers and can scale between two and six using a 70% ELU threshold. `jobs` stays at one worker, which still counts toward `total`.

For a single-application project, keep `workers` at the root beside `application`.
