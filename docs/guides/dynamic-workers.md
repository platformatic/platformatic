# Dynamic Workers

## Overview

Dynamic Workers is an automatic resource allocation algorithm that dynamically adjusts the number of workers for applications based on their Event Loop Utilization (ELU) metrics. It intelligently balances computational resources across multiple applications while respecting system constraints.

## How It Works

### Health Metrics

The algorithm uses two primary health metrics:

#### Event Loop Utilization (ELU)
ELU measures how busy the Node.js event loop is:
- **0.0** = Event loop is completely idle
- **1.0** = Event loop is fully saturated

ELU values are collected continuously from all workers and averaged over a configurable time window to smooth out temporary spikes and make stable scaling decisions.

#### Memory Usage
The algorithm tracks heap memory usage (`heapUsed` and `heapTotal`) for each worker. When making scaling decisions, it considers:
- **Total memory limit**: A configured maximum total memory (`maxMemory`), defaulting to 90% of the system's total memory, but always leaving at least 100 MB free
- **Available memory**: Calculated as `maxMemory - currently used memory`
- **Worker memory**: The average heap used by the workers of an application, plus an equal share of the memory that the process uses outside of the heaps

The system memory information is obtained from cgroup files when running in containerized environments (Docker, Kubernetes), or from the operating system otherwise. Inactive cached files are not counted as used memory, because Linux drops them when the container needs memory. This ensures that new workers are only started when there's sufficient memory available to accommodate them based on this estimate.

#### Time Windows
The algorithm uses different time windows for scale-up and scale-down decisions:
- **Scale-up time window** (`timeWindowSec`): A shorter window (default: 10 seconds) for detecting high utilization and scaling up quickly
- **Scale-down time window** (`scaleDownTimeWindowSec`): A longer window (default: 60 seconds) for detecting sustained low utilization before scaling down, preventing premature worker removal

### Scaling Logic

The algorithm operates in two modes:

1. **Reactive Mode**: Triggers immediately when any worker's ELU exceeds the scale-up threshold
2. **Periodic Mode**: Runs at regular intervals (default: every 60 seconds) regardless of metrics

Both modes run the same [scaling cycle](#scaling-cycle) for all the applications together.

#### Metric Collection
- Collects ELU and heap memory metrics from all active workers every second
- Only collects metrics from workers that have been running for at least the grace period (default: 30 seconds)
- Maintains a rolling time window of metrics for both scale-up (default: 10 seconds) and scale-down (default: 60 seconds) decisions
- Calculates average ELU and heap usage per application across all its workers using the appropriate time window
- Checks available memory by calculating `maxMemory - currently used memory`

### Scaling Cycle

Every cycle goes through the same steps. It decides how many workers each application gets, based on the configuration and on the metrics collected so far.

```mermaid
flowchart TD
    start([Cycle starts]) --> limits["1. Bring every application<br/>inside its minimum and maximum"]
    limits --> down["2. Remove 1 worker from every application<br/>with ELU below scaleDownELU"]
    down --> wants{"3. Does any application have<br/>ELU above scaleUpELU?"}
    wants -- No --> done([Cycle ends, the cooldown starts<br/>if something changed])
    wants -- Yes --> pick["Choose one application:<br/>highest priority, then highest ELU,<br/>then fewest workers"]
    pick --> room{"4. Is there room for 1 more worker?<br/>Total workers below total<br/>and enough available memory"}
    room -- Yes --> up[Add 1 worker to it]
    room -- No --> removed{"5. Was a worker removed<br/>in this cycle?"}
    removed -- Yes --> done
    removed -- No --> lower{"Does an application with a lower priority<br/>have more workers than its minimum?"}
    lower -- Yes --> take["Remove 1 worker from the application<br/>with the lowest priority"]
    lower -- No --> done
    up --> done
    take --> done
```

**1. Limits.** An application with fewer workers than its `minimum` gets the missing ones. An application with more workers than its `maximum` loses the extra ones.

**2. Scale down.** Every application whose ELU, averaged over `scaleDownTimeWindowSec`, is below `scaleDownELU` loses 1 worker, if it has more workers than its `minimum`. Many applications can scale down in the same cycle.

**3. Choose who scales up.** An application wants 1 more worker when its ELU, averaged over `timeWindowSec`, is above `scaleUpELU` and it has fewer workers than its `maximum`. Only one application scales up per cycle. It is chosen in this order:

1. The highest configured [`priority`](#application-priorities)
2. The highest ELU, if the priorities are equal
3. The fewest workers, if the ELUs are equal too

If its new worker does not fit in the available memory and a new worker of another application with the same priority does, that application is chosen. Applications with a lower priority wait for the next cycles.

**4. Check the room.** The chosen application gets 1 worker if both conditions are true:

- The number of all workers is below `total`.
- The new worker fits in the available memory, which is `maxMemory` minus the currently used memory. See [Memory Usage](#memory-usage) for how the memory of a new worker is estimated.

**5. No room.** If a worker was removed in this cycle, in step 1 or 2, nothing else happens: the next cycle checks if that freed enough room. Otherwise 1 worker is taken from an application with a lower priority that has more workers than its `minimum`, starting from the lowest priority. The chosen application gets its worker in one of the next cycles. If there is no such application, nothing happens.

**6. Cooldown.** If the cycle changed anything, the next cycle does not run until the `cooldown` has passed.

For example, `total` is `8`, `api` has `priority: 10` and 2 workers, and `reports` has the default priority, `minimum: 2` and 6 workers. `api` becomes overloaded and stays overloaded:

| Cycle | `api` | `reports` | What happens |
|-------|-------|-----------|--------------|
| 1 | 2 | 6 | `total` is reached, `reports` loses 1 worker |
| 2 | 2 | 5 | There is room, `api` gets 1 worker |
| 3 | 3 | 5 | `total` is reached again, `reports` loses 1 worker |
| 4 | 3 | 4 | There is room, `api` gets 1 worker |

Each cycle runs at least one `cooldown` after the previous one, so with the default settings `api` gets a new worker about every 40 seconds.

**Important Note on Scaling Limits**
Workers are never moved between applications with the same priority. If the maximum worker limit (`maxTotalWorkers`) is reached or there is insufficient memory, scaling up will not occur even if some applications have low utilization. To ensure critical applications can scale when needed, configure appropriate min/max worker limits or give them a higher [`priority`](#application-priorities).

### Application Priorities

By default all the applications are equally important. Set `priority` in the `workers` of an application to change it: a higher number is more important, the default is `0` and many applications can share the same priority.

```json
{
  "workers": {
    "dynamic": true,
    "total": 8
  },
  "applications": [
    { "id": "api", "path": "./services/api", "workers": { "priority": 10 } },
    { "id": "reports", "path": "./services/reports", "workers": { "minimum": 2 } }
  ]
}
```

- The application with the highest priority always scales up first.
- If there is no room for its new worker, because of the total workers or the memory, a worker is taken from the application with the lowest priority, even if that application is busy. One worker is taken per cycle, and an application never goes below its `minimum`. The new worker starts in one of the next cycles, when the room is really free. Nothing is taken in a cycle where another application scales down, because that might free enough room.
- If several applications share the lowest priority, the worker is taken from the one with the lowest ELU, then from the one with more workers.
- While an application waits for a worker, the ones with a lower priority do not scale up. An application that reached its `maximum` does not wait.

In the example, if `api` has 2 workers, `reports` has 6 and `api` becomes overloaded, `reports` is scaled down to 5 workers, and after the cooldown `api` is scaled up to 3. This is repeated while `api` is overloaded, until `reports` has 2 workers.

### Cooldown Period

After each scaling operation, the algorithm enters a cooldown period to prevent rapid oscillations. No scaling decisions are executed during cooldown, even if triggers occur.

## Configuration

### Global Workers Configuration

Add a `workers` property to your runtime configuration (`platformatic.json` or `watt.json`):

| Parameter | Description | Default |
|-----------|-------------|---------|
| **dynamic** | Enable dynamic worker scaling | `false` |
| **total** | Maximum total workers across all applications | `os.availableParallelism()` |
| **maxMemory** | Maximum total memory that can be used by all workers (bytes) | 90% of system total memory, leaving at least 100 MB free |
| **cooldown** | Cooldown period between scaling operations (milliseconds) | 20000 |
| **gracePeriod** | Delay after worker startup before collecting metrics (milliseconds) | 30000 |
| **scaleUpELU** | ELU threshold to trigger scaling up (0-1) | 0.8 |
| **scaleDownELU** | ELU threshold to trigger scaling down (0-1) | 0.2 |

Example:
```json
{
  "workers": {
    "dynamic": true,
    "total": 10,
    "gracePeriod": 30000
  }
}
```

### Per-Application Configuration

Individual applications can configure their worker limits using the `workers` property in the application config or the `runtime` section:

| Parameter | Description | Default |
|-----------|-------------|---------|
| **dynamic** | Enable dynamic worker scaling for this application | Global setting |
| **initial** | Workers this application starts with, kept between `minimum` and `maximum` | `minimum` |
| **minimum** | Minimum workers for this application | 1 |
| **maximum** | Maximum workers for this application | Global total |
| **priority** | [Priority](#application-priorities) of this application, higher is more important | 0 |
| **scaleUpELU** | ELU threshold to trigger scaling up for this application (0-1) | Global setting |
| **scaleDownELU** | ELU threshold to trigger scaling down for this application (0-1) | Global setting |

Example (in application's `platformatic.json`):
```json
{
  "runtime": {
    "workers": {
      "dynamic": true,
      "minimum": 2,
      "maximum": 6
    }
  }
}
```

## Behavior Examples

### Example 1: Scale Up (Under Limit, Sufficient Memory)

**Initial State:**
- App A: 2 workers, ELU = 0.85, avg heap = 500MB
- App B: 1 worker, ELU = 0.3, avg heap = 300MB
- Total: 3 workers, Max: 10
- Available memory: 4GB

**Analysis:**
- App A exceeds scale-up threshold (0.85 > 0.8)
- Under max worker limit (3 < 10)
- Sufficient memory available (4GB > 500MB needed for new worker)

**Decision:** Scale up App A to 3 workers

**Result:**
- App A: 3 workers
- App B: 1 worker

---

### Example 2: At Worker Limit - No Scaling

**Initial State:**
- App A: 2 workers, ELU = 0.9, avg heap = 600MB
- App B: 2 workers, ELU = 0.3, avg heap = 400MB
- Total: 4 workers, Max: 4
- Available memory: 2GB

**Analysis:**
- App A needs scaling (ELU = 0.9 > 0.8)
- At max worker limit (4 = 4)
- App B is below scale-down threshold (0.3 > 0.2)

**Decision:** No scaling (at max worker limit)

**Result:**
- App A: 2 workers (unchanged)
- App B: 2 workers (unchanged)

---

### Example 3: Scale Down Only

**Initial State:**
- App A: 2 workers, ELU = 0.5
- App B: 3 workers, ELU = 0.1
- Total: 5 workers, Max: 10

**Decision:** Scale down App B to 2 workers (ELU below threshold)

**Result:**
- App A: 2 workers (unchanged)
- App B: 2 workers

---

### Example 4: Multiple Scale Downs

**Initial State:**
- App A: 3 workers, ELU = 0.15
- App B: 2 workers, ELU = 0.18
- App C: 2 workers, ELU = 0.6

**Decision:** Scale down both App A and App B

**Result:**
- App A: 2 workers
- App B: 1 worker
- App C: 2 workers

---


### Example 5: No Action (Insufficient Memory)

**Initial State:**
- App A: 2 workers, ELU = 0.85, avg heap = 1.5GB
- App B: 1 worker, ELU = 0.3, avg heap = 500MB
- Total: 3 workers, Max: 10
- maxMemory: 10GB
- Currently used memory: 9GB
- Available memory: 1GB (10GB - 9GB)

**Analysis:**
- App A needs scaling (ELU = 0.85 > 0.8)
- Under max worker limit (3 < 10)
- Insufficient memory for new worker (1GB available < 1.5GB needed for new worker)
- App B cannot be scaled down (already at minWorkers = 1)

**Decision:** No scaling (insufficient memory and no workers to reallocate)

