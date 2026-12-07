# Prioritized Load Shedding

Platformatic Gateway can reject low priority requests while the application they target is busy, so that the capacity which is left goes to the requests that matter the most. A typical use is a server-side rendered frontend which, under load, stops serving crawlers first, then anonymous visitors, and keeps serving logged-in users.

:::caution
This feature is experimental: its configuration and its behavior can change in a minor release.
:::

## How it works

The runtime measures the event loop utilization (ELU) of the workers of each application once per second and publishes it in memory shared with all the workers. The gateway reads it for each proxied request, without exchanging messages, and compares the mean utilization of the workers of the target application with a threshold which depends on the priority of the request:

1. While the utilization is not above the lowest configured threshold, requests are proxied without being classified.
2. Otherwise the request is passed to a function you provide, which returns the name of its priority.
3. If the priority has a threshold and the utilization is above it, the request is rejected, by default with a `503 Service Unavailable` and a `Retry-After` header. Any other request is proxied.

There is no queue. An application cannot give back a request it has already received and processes requests in arrival order, so the only point where priorities can be applied is before a request is forwarded; and a page render which waited in a queue is likely to be delivered to a client which has already left.

Load shedding fails open. Requests are proxied when the load of the application is unknown or older than `maxAge`, when the application has no running workers, when the classifier throws or returns a priority without a threshold, and when the gateway does not run in a runtime.

## Enable load shedding

Configure load shedding under `gateway.loadShedding`:

```json
{
  "gateway": {
    "loadShedding": {
      "classifier": "./classify.js",
      "priorities": {
        "crawler": { "maxELU": 0.6 },
        "anonymous": { "maxELU": 0.85 }
      }
    },
    "applications": [
      {
        "id": "frontend",
        "proxy": {
          "prefix": "/"
        }
      }
    ]
  }
}
```

With this configuration, requests classified as `crawler` are rejected while the workers of `frontend` are on average more than 60% busy, the ones classified as `anonymous` while they are more than 85% busy, and any other request is always proxied.

## The classifier

The classifier is a module which exports a function, either as the default export or as `classify`. It receives the Fastify request and returns the name of the priority of the request, or a promise of it:

```js
const crawlers = /bot|crawler|spider|slurp/i

export default function classify (request) {
  // Static assets are cheap and needed by the pages which were already served
  if (request.url.startsWith('/_next/static/')) {
    return
  }

  if (crawlers.test(request.headers['user-agent'] ?? '')) {
    return 'crawler'
  }

  if (!request.headers.cookie?.includes('session=')) {
    return 'anonymous'
  }

  return 'user'
}
```

Keep the following in mind when writing one:

- It only runs while the application is under load, so this is when its cost is paid: keep it cheap.
- Requests with a priority which is not listed in `priorities`, like `user` above, and requests for which nothing is returned are never rejected.
- A classifier which throws, or which returns a promise that rejects, does not fail the request: the error is logged and the request is proxied.
- The `User-Agent` header and the presence of a cookie are trivial to forge. The example above protects against well-behaved crawlers, which announce themselves; to protect against anything else, derive the priority from something the client cannot fake, such as the signature of a session cookie.

## Options

- **`classifier`** (`string`, required) - Path to the classifier module. Relative paths are resolved from the application root.
- **`priorities`** (`object`, required) - The priorities which can be rejected, by name. Each one is an object with:
  - **`maxELU`** (`number`, required) - Requests with this priority are rejected while the mean event loop utilization of the workers of the application they target is above this value, between `0` and `1`.
- **`enabled`** (`boolean`) - Set it to `false` to turn load shedding off without removing its configuration. Default: `true`.
- **`statusCode`** (`number`) - The status code of the response to a rejected request. Default: `503`.
- **`retryAfter`** (`number`) - The value of the `Retry-After` header of the response to a rejected request, in seconds. `0` omits the header. Default: `10`.
- **`maxAge`** (`number`) - How old the load of an application can be, in milliseconds, before it is ignored and no request is rejected. Default: `5000`.

## Rejected requests

A rejected request never reaches the application. The gateway answers with the configured status code, a `Retry-After` header, `Cache-Control: no-store` and a JSON body:

```json
{
  "statusCode": 503,
  "code": "PLT_GATEWAY_LOAD_SHED",
  "error": "Service Unavailable",
  "message": "The application is busy, retry later."
}
```

Search engines generally treat a `503` with `Retry-After` as a request to slow down, and keep the pages they already indexed as long as it does not last for days.

When metrics are enabled, the `gateway_load_shedding_shed_count` counter reports the number of rejected requests, with the `application` and `priority` labels.

## Limitations

- Only the requests proxied to applications of the same runtime are considered. Requests to external origins, to the composed OpenAPI and GraphQL routes, and WebSocket upgrades are never rejected.
- The load is the mean of all the workers of the application over the last second. Requests are distributed in round-robin, so a single saturated worker among idle ones does not trigger shedding.
- Thresholds are not smoothed: rejecting a priority lowers the utilization, which can admit that priority again a second later. Expect a priority which sits right at its threshold to alternate between served and rejected.
- The event loop utilization reports how busy the threads of the application are, which is what limits server-side rendering. An application which is slow because it waits on a database or on another service is not seen as busy.
- Each gateway worker decides on its own, from the same shared data. Nothing is coordinated among different instances of the runtime.
