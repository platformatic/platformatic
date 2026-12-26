import Issues from '../../getting-started/issues.md';

# Configuration

Platformatic Gateway can be configured with a [configuration file](#configuration-files) in the different file formats below. The Gateway also supports use of environment variables as setting values with [environment variable placeholders](../gateway/configuration.md#setting-and-using-env-placeholders).

## Configuration Files

Platformatic will automatically detect and load configuration files found in the current working directory with the file names listed [here](../../file-formats.md#configuration-files).

## Supported File Formats

For detailed information on supported file formats and extensions, visit our [Supported File Formats and Extensions](../../file-formats.md#supported-file-formats) page

## Configuration Settings

Configuration file settings are grouped as follows:

- **`basePath`** **(required)**: Configures the [basePath](../service/configuration.md#basePath).
- **`server`** **(required)**: Configures the [server settings](../service/configuration.md#server)
- **`gateway`**: Specific settings for Platformatic Gateway, such as application management and API composition.
- **`plugins`**: Manages additional functionality through [plugins](../service/configuration.md#plugins).
- **`telemetry`**: Handles [telemetry data reporting](../service/configuration.md#telemetry).
- **`watch`**: Observes file changes for [dynamic updates](../service/configuration.md#watch).

Sensitive data within these settings should use [configuration placeholders](#configuration-placeholders) to ensure security.

### Gateway

Configure `@platformatic/gateway` specific settings such as `applications` or `refreshTimeout`:

- **`applications`** (`array`, default: `[]`) — is an array of objects that defines
  the applications managed by the gateway. Each application object supports the following settings:
  - **`id`** (**required**, `string`) - A unique identifier for the application. Use a Platformatic Runtime application id if the application is executing inside [Platformatic Runtime context](../runtime/overview.md#platformatic-runtime-context).
  - **`enabled`** (`boolean`, `string`, or `object`) - If `false`, the gateway leaves the application out: it is not proxied or composed, and the gateway does not depend on it. Boolean strings and environment variable placeholders are supported. It can also be an object where each key is an environment name (`production` or `development`) and each value is a boolean; if the current environment does not match any key, the application is enabled. Default: `true`. It has the same shape as the runtime's [`enabled`](../runtime/configuration.md) of an application.

    Inside [Platformatic Runtime context](../runtime/overview.md#platformatic-runtime-context), the gateway also leaves out an application that the runtime's [`enabled`](../runtime/configuration.md) disables. So a gateway can name an application that only runs in development. An application that does not exist in the runtime is still reported as a missing dependency.
  - **`origin`** (`string`) - A service origin. Skip this option if the service is executing inside [Platformatic Runtime context](../runtime/overview.md#platformatic-runtime-context). In this case, application `id` will be used instead of origin.
  - **`openapi`** (`object`) - The configuration file used to compose [OpenAPI](#openapi) specification.
  - **`graphql`** (`object`) - The configuration for the [GraphQL](#graphql) application.
  - **`proxy`** (`object` or `false`) - Service proxy configuration. If `false`, the application proxy is disabled. Supports the following options:
    - **`prefix`** (`string`) - Service proxy prefix. All application routes will be prefixed with this value.
    - **`rewritePrefix`** (`string`) - Rewrite the prefix to the specified string before sending to the upstream. The default is determined by the target capability.
    - **`rewriteLocationHeader`** (`boolean`) - Controls rewriting of relative `Location` response headers from the upstream. When enabled, the gateway rewrites redirects from `rewritePrefix` to `prefix`. Set to `false` to forward relative `Location` headers unchanged. The default is `true` unless overridden by the target capability.
    - **`headers`** (`object`) - Headers to set on each request proxied to the application, by name, after the gateway's own (`x-forwarded-*`). A `null` value removes the header instead, such as `cookie`, so a session of the gateway's own is not sent on. A header that `custom.getHeadersOverride` returns for a request is left as the hook set it. Values can name environment variables, as `{PLT_UPSTREAM_TOKEN}`. A WebSocket upgrade is sent the headers of the request as the hooks left them, with these changes and the gateway's `x-forwarded-*`, less the headers of the handshake itself (`connection`, `upgrade`, `host`, `sec-websocket-*`).
    - **`responseHeaders`** (`object`) - Headers to set on each response proxied from the application, by name, after the `Location` rewrite and before the hooks of `custom`. A `null` value removes the header instead.
    - **`methods`** (`array of string`, default: `['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']`) - HTTP methods handled by this proxy application. Useful when multiple applications share the same `prefix` and need method-based routing.

      :::note
      `HEAD` is not part of the configurable list. It is implicitly handled when a matching `GET` route exists.
      :::

    - **`routes`** (`array of string`, default: `['/', '/*']`) - Route patterns handled by this proxy application. Useful when multiple applications share the same `prefix` and need path-based routing. Route patterns follow Fastify route syntax for parameters and wildcards (for example, `/users/:id` and `/public/*`). See the [Fastify route URL syntax documentation](https://fastify.dev/docs/latest/Reference/Routes/#url-building) for details.
    - **`hostname`** (`string` or `object`) - A domain name this application is reachable at. It will be matched against requests' `Host` header. It is either a string, or an object with the following properties:
      - **`name`** (`string`) - The domain name.
      - **`root`** (`boolean`, default: `true`) - Whether the application is proxied at the root of that host.

      With a string, or with `root` set to `true`, the application is accessible without the prefix when the Host header matches, and at its prefix on every other host. With `root` set to `false`, the application is proxied at its prefix of that host alone: it is not proxied at the root of that host, nor at its prefix on any other host, and a request of another host goes on to the other routes it matches, such as another application proxied at `/`. A host with `root` set to `false` does not exclude the prefixes of the other applications from it; only a host proxied at the root of an application does.
    - **`compression`** (`boolean`) - Set to `false` to leave the responses of this application alone when [`compression`](#compression) is enabled: the gateway does not compress them and forwards the `Accept-Encoding` header of the client unchanged. Use it for an application which serves its own pre-compressed files, such as a Vite application with `vite.preCompressed`.
    - **`upstream`** (`string`) - The origin URL to proxy requests to. Required for external services. Not needed for Platformatic Runtime applications where the application `id` is used; will be ignored when using `custom.getUpstream`.
    - **`ws`** (`object`) - WebSocket proxy configuration. Supports the following options:
      - **`upstream`** (`string`) - The WebSocket upstream URL (e.g., `ws://localhost:3000`). Required for external services. Not needed for Platformatic Runtime applications exposing a TCP server (started with the `useHttp` or `websocket` flags): the gateway resolves their WebSocket upstream automatically, re-resolving it on every new connection so that new connections keep working across application restarts. Note that a connection arriving in the short window between a worker going away and the gateway observing its replacement can still be dialed against the previous port; the next connection succeeds.
      - **`backpressureTimeout`** (`number` or `"Infinity"`) - Milliseconds a WebSocket link may flush nothing, while the gateway holds back one side for the other, before the gateway drops it. A client that stops reading is dropped after this. Use `"Infinity"` to never drop a stalled link. When unset, the default of `@fastify/http-proxy` applies (30 seconds). Values can name environment variables, as `{PLT_WS_BACKPRESSURE_TIMEOUT}`.
      - **`reconnect`** (`object`) - WebSocket reconnection settings:
        - **`pingInterval`** (`number`) - Interval in milliseconds between ping messages to keep the connection alive.
        - **`maxReconnectionRetries`** (`number`) - Maximum number of reconnection attempts.
        - **`reconnectInterval`** (`number`) - Initial delay in milliseconds between reconnection attempts.
        - **`reconnectDecay`** (`number`) - Multiplier for the reconnection interval on each retry.
        - **`connectionTimeout`** (`number`) - Timeout in milliseconds for establishing a connection.
        - **`reconnectOnClose`** (`boolean`) - Whether to reconnect when the connection is closed.
        - **`logs`** (`boolean`) - Enable logging for WebSocket reconnection events.
      - **`hooks`** (`object`) - WebSocket hooks configuration:
        - **`path`** (`string`) - Path to a JavaScript/TypeScript file that exports WebSocket lifecycle hooks (e.g., `onConnect`, `onReconnect`, `onDisconnect`, `onIncomingMessage`, `onOutgoingMessage`, `onPong`).
    - **`custom`** (`object`) - Custom proxy logic configuration. This is a supported public API: external modules and addons can rely on this contract to implement per-request routing, for example to route requests to different versions of the same application based on a header or a cookie. Supports the following options:
      - **`path`** (**required**, `string`) - Path to a JavaScript/TypeScript file that exports the custom proxy hooks. The module can either export the hooks object directly (as the default export) or export a factory function `(options) => hooks` (synchronous or asynchronous) which receives the `options` value below and returns the hooks object.
      - **`options`** (`object`) - An arbitrary JSON object which is passed to the factory function exported by the module referenced in `path`. It is ignored when the module exports the hooks object directly.

      The hooks object supports the following properties, all optional. Each configured hook must be a function;
      otherwise startup fails with `PLT_GATEWAY_INVALID_CUSTOM_HANDLER` and the hook name:

      - **`preRewrite`** (`function`) - A function `(url, params, prefix) => string` that can be used to modify the request URL. See [@fastify/http-proxy](https://github.com/fastify/fastify-http-proxy?tab=readme-ov-file#prerewrite).
      - **`preValidation`** (`function`) - A function that runs before proxying. Can be either:
        - An async function: `(request, reply) => Promise<boolean>` - Return `false` to stop the request proxying and return an error. Return `true` or `undefined` to continue.
        - A callback function: `(request, reply, done) => void` - Call `done()` to continue or `done(error)` to stop with an error.
          See [fastify preValidation hook](https://fastify.dev/docs/latest/Reference/Hooks/#prevalidation) for further information.
      - **`getUpstream`** (`function`) - A function `(request, base) => string` that dynamically determines the upstream URL for each request. Receives the request object and the base upstream URL. Note: `request.body` is a readable stream by default. If you need to access the body content as JSON or string in `getUpstream`, use `preValidation` to parse the body first. See [@fastify/fastify-reply-from](https://github.com/fastify/fastify-reply-from?tab=readme-ov-file#getupstreamrequest-base) for further information.

        When `getUpstream` is provided, the following guarantees apply:

        - The `upstream` setting is ignored and `base` may be `undefined`, so the function must always return a full origin (for example `http://127.0.0.1:3042` or `http://my-application.plt.local`).
        - When running inside Platformatic Runtime or Watt, the returned origin can be the internal mesh address `http://<application-id>.plt.local` of **any** application in the runtime, including applications which are **not** listed in the gateway `applications` configuration. Such requests are routed through the runtime mesh network. This makes it possible to keep a single logical entry in the gateway configuration and dispatch each request to one of several runtime applications (for example several versions of the same application) at runtime.
        - When no `ws.upstream` is configured, `getUpstream` also selects the upstream for WebSocket connections. It is invoked once per connection with the upgrade request at upgrade time.
      - **`rewriteHeaders`** (`function`) - A function `(headers, request) => headers` invoked with the response headers received from the upstream (after the gateway performed its internal `Location` header rewriting) and the original request. It must return the headers object to send back to the client. Use it, for example, to add a `Set-Cookie` header which pins a client to the upstream selected by `getUpstream`. Since both hooks receive the same request object, `getUpstream` can attach data to it (e.g. `request.selectedUpstream = ...`) and `rewriteHeaders` can read it back.
      - **`onError`** (`function`) - A function `(reply, { error }) => void` invoked when proxying a request fails. The gateway first logs the error, then invokes this hook instead of its default handler (which forwards the error to the client). Use `reply` to send a custom response. See [@fastify/fastify-reply-from](https://github.com/fastify/fastify-reply-from?tab=readme-ov-file#onerrorreply-error) for further information.
      - **`getHeadersOverride`** (`function`) - A synchronous or asynchronous function `(request) => ({ request, response })`, called once after `preValidation` and before the proxy handler. Both returned maps are optional and contain string or string-array header values, or `null` to remove the header. Request overrides are applied before `wrappingHandler`, upstream selection and deduplication, so a removed `cookie` no longer makes deduplication skip the request. They are applied to the proxied request last, after the gateway's own headers (`x-forwarded-*`) and those of `headers` above, so they can replace or remove those too. Response overrides take precedence immediately after `rewriteHeaders`. They are also available on `reply` before a wrapping handler sends early output, and are applied separately for each deduplicated client without storing them in the shared response. Header names are case-insensitive. An override replaces the whole header, including the full `Set-Cookie` array; headers not returned are preserved. Invalid results fail with `PLT_GATEWAY_INVALID_HEADERS_OVERRIDE` before acquiring upstream.
      - **`wsRewriteRequestHeaders`** (`function`) - A function `(headers, request) => headers` invoked once for each WebSocket connection, with the headers that the gateway would send to the upstream (those of the upgrade request as the hooks left them, `proxy.headers` and `custom.getHeadersOverride`, less the headers of the handshake itself) and the upgrade request. It must return the headers to send. Use it, for example, to remove or replace headers of the client on the upstream link. Headers that belong to the handshake of each hop (`host`, `connection`, `upgrade`, `sec-websocket-*`) must not be forwarded.

        For example, the module referenced by `custom.path` can export:

        ```js
        export default {
          async getHeadersOverride (request) {
            const session = await resolveSession(request)
            return {
              request: { cookie: `session=${session.id}` },
              response: { 'set-cookie': [`session=${session.id}; Path=/; HttpOnly; Secure`] }
            }
          }
        }
        ```

        `resolveSession` is application-provided. Cookie conversion, merging existing cookies and any header prefixing belong to this function; the gateway performs no implicit mapping between request and response headers. The application is responsible for keeping its response consistent with the overrides. Normal output processing, including compression, still applies.

    :::note
    If the prefix is not explicitly set, the gateway and the application will try to find the best prefix for the application.

    First of all, if the application code used the `platformatic.setBasePath` (which is always available in each application),
    then the value will become the application prefix.

    The next attempt will be to let the application autodetect its own prefix by using the configuration (as the `basePath` setting for `@platformatic/service`)
    or by autodetecting the prefix from the host application (like Next.js).

    When none of the criteria above successfully lead to a prefix, the application ID is chosen as last fallback to ensure there are not routing conflicts.
    :::

    **Example: Basic HTTP Proxy**

    ```json
    {
      "id": "external-api",
      "proxy": {
        "prefix": "/api",
        "upstream": "https://api.example.com"
      }
    }
    ```

    **Example: Method/Route-based Proxy Selection**

    ```json
    {
      "id": "public-read-api",
      "proxy": {
        "prefix": "/",
        "methods": ["GET"],
        "routes": ["/public/*"]
      }
    }
    ```

    **Example: WebSocket Proxy with Reconnection**

    ```json
    {
      "id": "ws-service",
      "proxy": {
        "prefix": "/ws",
        "upstream": "http://localhost:3000",
        "ws": {
          "upstream": "ws://localhost:3000",
          "reconnect": {
            "pingInterval": 5000,
            "maxReconnectionRetries": 10,
            "reconnectInterval": 1000,
            "reconnectDecay": 1.5,
            "connectionTimeout": 5000,
            "reconnectOnClose": true,
            "logs": true
          }
        }
      }
    }
    ```

    **Example: Custom Proxy Logic**

    ```json
    {
      "id": "dynamic-router",
      "proxy": {
        "prefix": "/",
        "custom": {
          "path": "./custom-proxy.js"
        }
      }
    }
    ```

    Where `custom-proxy.js` exports:

    ```javascript
    export default {
      preRewrite: url => {
        return url.replace(/^\/admin/, '')
      },
      preValidation: async (request, reply) => {
        // Validate request before proxying
        if (!request.headers['authorization']) {
          reply.code(401).send({ error: 'Unauthorized' })
          return false
        }
        return true
      },
      getUpstream: (request, base) => {
        // Route to different upstreams based on request
        if (request.url.startsWith('/v2')) {
          return 'http://api-v2.example.com'
        }
        return 'http://api-v1.example.com'
      }
    }
    ```

    **Example: Per-Request Version Routing (header or cookie based)**

    A single logical application is listed in the gateway configuration, while the requests
    are dispatched at runtime to several applications running in the same runtime
    (for example several versions of the same application). The target applications
    do not need to be listed in the gateway configuration: any `http://<application-id>.plt.local`
    origin is routed through the runtime mesh network.

    ```json
    {
      "id": "main",
      "proxy": {
        "prefix": "/",
        "custom": {
          "path": "./version-router.js",
          "options": {
            "header": "x-app-version",
            "cookie": "app-version",
            "fallback": "main"
          }
        }
      }
    }
    ```

    Where `version-router.js` exports a factory function receiving `custom.options`:

    ```javascript
    function parseCookies (header) {
      const cookies = {}

      for (const part of (header ?? '').split(';')) {
        const index = part.indexOf('=')

        if (index !== -1) {
          cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
        }
      }

      return cookies
    }

    export default function createVersionRouter (options) {
      return {
        getUpstream (request) {
          // Select the version via a request header or a cookie
          const version =
            request.headers[options.header] ?? parseCookies(request.headers.cookie)[options.cookie]

          if (version) {
            request.selectedVersion = version
            return `http://${version}.plt.local`
          }

          return `http://${options.fallback}.plt.local`
        },
        rewriteHeaders (headers, request) {
          // Pin the client to the selected version on subsequent requests
          if (request.selectedVersion) {
            headers['set-cookie'] = `${options.cookie}=${request.selectedVersion}; Path=/`
          }

          return headers
        },
        onError (reply, { error }) {
          reply.code(503).send({ error: 'Selected version is unavailable' })
        }
      }
    }
    ```

    **Example: Route requests to separate worker pools**

    To reserve workers for different types of traffic, register the same application directory
    twice in the root `watt.json`. Each ID gets its own [worker pool](../runtime/configuration.md):
    five workers for `foo` and three for `bar`.
    Start the runtime with `wattpm start`. Development mode runs only one worker per application.

    This example was tested with `wattpm`, `@platformatic/runtime` and `@platformatic/gateway`
    3.82.1, which require Node.js 22.19.0 or later. It assumes an existing Watt application in `./app`.

    ```json
    {
      "module": "@platformatic/runtime",
      "entrypoint": "gateway",
      "applications": [
        { "id": "gateway", "path": "./gateway" },
        { "id": "foo", "path": "./app", "workers": 5 },
        { "id": "bar", "path": "./app", "workers": 3 }
      ]
    }
    ```

    In `gateway/watt.json`, expose one route for both pools. The gateway can reach `bar`
    through the runtime mesh without registering a second proxy for `/`.

    ```json
    {
      "module": "@platformatic/gateway",
      "gateway": {
        "applications": [
          {
            "id": "foo",
            "proxy": {
              "prefix": "/",
              "custom": { "path": "./route-traffic.js" }
            }
          }
        ]
      }
    }
    ```

    In `gateway/route-traffic.js`, route requests with `x-pool: bar` to `bar`. All other
    requests go to `foo`. If clients should not choose their pool, configure your edge
    proxy to overwrite or remove any client-supplied `x-pool` header.

    ```javascript
    export default {
      getUpstream (request) {
        return request.headers['x-pool'] === 'bar' ? 'http://bar.plt.local' : 'http://foo.plt.local'
      }
    }
    ```

    This routes requests without a load-shedding policy. The pools still share the CPU and
    memory of the Watt process.

    **Example: Hostname-based Routing**

    ```json
    {
      "id": "multi-tenant",
      "proxy": {
        "hostname": "tenant1.example.com",
        "upstream": "http://tenant1-service"
      }
    }
    ```

    **Example: An application at its prefix of one host alone**

    The `api` application is proxied at `/api` of `api.example.com` only, while the `site` application is proxied at `/` of every host, `api.example.com` included for the paths `api` does not handle.

    ```json
    {
      "applications": [
        {
          "id": "api",
          "proxy": {
            "prefix": "/api",
            "hostname": { "name": "api.example.com", "root": false }
          }
        },
        {
          "id": "site",
          "proxy": { "prefix": "/" }
        }
      ]
    }
    ```

- **`openapi`** (`object`) - See the Platformatic Service [openapi](../service/configuration.md#service) option for more details.
- **`graphql`** (`object`) - Has the Platformatic Service [graphql](../service//configuration.md#service) options, plus
  - **`addEntitiesResolvers`** (`boolean`) - Automatically add related entities on GraphQL types, following the applications entities configuration. See [graphql-composer entities](https://github.com/platformatic/graphql-composer#gateway-entities) for details.
  - **`defaultArgsAdapter`** (`function` or `string`) - The default `argsAdapter` function for the entities, for example for the `@platformatic/db` mapped entities queries.

  ```js
  graphql: {
    defaultArgsAdapter: partialResults => ({ where: { id: { in: partialResults.map(r => r.id) } } })
  }
  ```

  or with the [metaline](https://github.com/platformatic/metaline) syntax, especially in the case of using the json configuration.

  ```json
  "defaultArgsAdapter": "where.id.in.$>#id"
  ```

  - **`onSubgraphError`** (`function`) - Hook called when an error occurs getting schema from a subgraph. The arguments are:
    - `error` (`error`) - The error message
    - `subgraphName` (`string`) - The erroring subgraph
  - **`subscriptions`** (`boolean`) - Compose the `Subscription` type of the GraphQL applications, and serve its fields over WebSocket at the gateway's `/graphql`, with the `graphql-transport-ws` protocol. Default is `false`, and the `Subscription` type of the applications is left out. See [subscriptions](#subscriptions).

  #### Subscriptions

  With `graphql.subscriptions` set to `true`, a client subscribes at the gateway's `/graphql` as it would at the GraphQL application that publishes the field. The gateway subscribes to that application over WebSocket for each subscription of a client, and passes each event it publishes through. The subscription is closed when the client unsubscribes or disconnects, and the client's subscription ends with the error of the application when it answers with errors, closes the connection or is not reachable.

  ```json
  {
    "gateway": {
      "applications": [{ "id": "books", "graphql": true }],
      "graphql": { "subscriptions": true }
    }
  }
  ```

  - **Headers.** The headers of the client's upgrade request, as the gateway's hooks have left them, are sent to the application in its handshake, as the headers of a query are: a header an authentication hook of the gateway sets on the caller reaches the application, and replaces the one a client sent. The headers of the client's own connection (`host`, `connection`, `upgrade`, `sec-websocket-*`) are not sent. What the client sends in the payload of `connection_init` is never sent as a header, though Mercurius adds it to the headers of the request when the client subscribes: a client can not set a header of the caller that way.
  - **TCP.** A WebSocket can not be opened over the Runtime's mesh, so an application of the Runtime whose subscriptions are composed must expose a TCP server: set `"websocket": true` on the application in the Runtime configuration, or make it listen on a TCP port (e.g. `"useHttp": true`). The gateway subscribes at the address the Runtime tells it as each subscription comes, so it is the one of the application's current worker. Otherwise the gateway does not start, with the error [`PLT_GATEWAY_GRAPHQL_SUBSCRIPTION_NO_TCP_UPSTREAM`](../errors.md). An application of another host is subscribed to at its `graphql.host`, or its `origin`.
  - **Application.** A GraphQL application publishes subscriptions as [Mercurius](https://mercurius.dev/#/docs/subscriptions) does, with `subscription: true`, over the `graphql-transport-ws` protocol.

- **`refreshTimeout`** (`number`) - The number of milliseconds to wait for check for changes in the applications. If not specified, the default value is `1000`; set to `0` to disable. This is only supported if the Gateway is running within a [Platformatic Runtime](../runtime/overview.md).

- **`restartOnApplicationChange`** (`boolean`) - Whether to restart the Gateway when an application is added to or removed from the Runtime, so it can recompose its routes. Default is `true`, and that is what you want for a Gateway that proxies applications registered in the Runtime.

  Set it to `false` only for a Gateway that does **not** route from the application registry — one that resolves its upstreams some other way, such as from shared state written by a Runtime extension. Restarting an application replaces its workers one at a time: with two or more workers and `SO_REUSEPORT` the listening socket survives, but with a single worker (the default, and the only option where `SO_REUSEPORT` is unavailable) the Runtime has no open port until the replacement worker has booted. For a Gateway that has nothing to recompose, that window is pure downtime.

  Opting out means a newly added application is **not** proxied until the Gateway is restarted by something else. This is only supported if the Gateway is running within a [Platformatic Runtime](../runtime/overview.md).

- **`addEmptySchema`** (`boolean`) - Deprecated, it no longer has any effect. Responses which declare no body - a `204`, a `304`, or any other status code whose response object has no `content` - always keep their status code in the composed OpenAPI specification, and are documented without a body.

- **`handler`** (`string`) - Path to a JavaScript or TypeScript module that exports a custom proxy handler, either as `handler` or as the default export. The handler receives `(request, reply, dest, options)`, where `dest` is the rewritten proxy destination and `options` are the reply options passed to `reply.from()`. By default, proxied requests call `reply.from(dest, options)`; use this option to customize that behavior.

  ```js title="handler.js"
  export function handler (request, reply, dest, options) {
    if (request.headers['x-custom-response'] === 'true') {
      return reply.send({ dest })
    }

    return reply.from(dest, options)
  }
  ```

  ```json title="Example JSON object"
  {
    "gateway": {
      "handler": "./handler.js",
      "applications": [
        {
          "id": "api",
          "proxy": {
            "prefix": "/api",
            "upstream": "http://localhost:3000"
          }
        }
      ]
    }
  }
  ```

- **`deduplication`** (`object`) - Deduplicates concurrent proxied requests with the same computed key. The first request is sent upstream, while matching concurrent requests wait for the first response and replay it. This can be configured globally under `gateway.deduplication` or per application under `gateway.applications[].proxy.deduplication`. Application-level settings override global settings. If both `handler` and `deduplication` are configured, deduplication runs first and the winning request is delegated to the custom handler. See [Request Deduplication](./deduplication.md) for usage examples.

  Supported options:

  - **`enabled`** (`boolean` or `string`) - Enables deduplication. Default: `false`.
  - **`storage`** (`object`) - Storage backend configuration.

    Supported sub-options:

    - **`adapter`** (`string`, default: `memory`) - Selects the storage backend. Storage keeps in-flight locks and replayable responses: use `memory` within one gateway instance, or `valkey` to coordinate across gateway workers, instances, or pods through a Redis-compatible Valkey server.
    - **`url`** (`string`, required when `adapter` is `valkey`) - Redis-compatible Valkey connection URL. Example: `redis://127.0.0.1:6379`.
    - **`prefix`** (`string`, optional, only used when `adapter` is `valkey`) - Prefix prepended to every gateway deduplication key stored in Valkey. Use this when multiple applications share the same Valkey instance.

    Examples:

    ```json
    {
      "adapter": "memory"
    }
    ```

    ```json
    {
      "adapter": "valkey",
      "url": "redis://127.0.0.1:6379",
      "prefix": "my-app"
    }
    ```

  - **`methods`** (`array of string`, default: `['GET', 'HEAD']`) - Methods eligible for deduplication when `routes` is not specified.
  - **`headers`** (`array of string`, default: `['authorization', 'accept', 'accept-encoding', 'accept-language']`) - Request headers included in the default deduplication key.
  - **`skipHeaders`** (`array of string`, default: `['cookie']`) - Request headers whose presence bypasses deduplication entirely. These headers are evaluated independently from the headers used to construct the key. Real-browser cookies are per user, so cookie-bearing requests skip the deduplication overhead by default.
  - **`routes`** (`array`) - Optional route whitelist. When specified, routes decide whether deduplication applies instead of `methods` alone. Routes use `find-my-way` syntax and accept either `method` or `methods` plus `path`.
  - **`key`** (`string`) - Path to a JavaScript or TypeScript module exporting a synchronous `computeDeduplicationKey(request, context)` function to customize key computation.
  - **`timeout`** (`number`, default: `1000`) - Milliseconds a duplicate request waits for the leader response before retrying lock acquisition.
  - **`retries`** (`number`, default: `3`) - Number of additional deduplication attempts before falling back to a normal proxied request.
  - **`ttl`** (`number`, default: `10000`) - Milliseconds stored responses remain available for waiting requests.
  - **`lockTtl`** (`number`, default: `500`) - Milliseconds before an in-flight lock expires.

  Default key computation uses the configured application `origin`, request method, rewritten proxy URL including query string, and the configured request headers.

  ```json
  {
    "gateway": {
      "deduplication": {
        "enabled": true,
        "storage": {
          "adapter": "valkey",
          "url": "redis://127.0.0.1:6379",
          "prefix": "my-app"
        },
        "routes": [
          { "method": "GET", "path": "/blog/*" }
        ]
      }
    }
  }
  ```

  A custom key module receives the request and the default key context. The function must be synchronous:

  ```js
  export function computeDeduplicationKey (request, context) {
    return `${context.origin}:${context.method}:${context.url}`
  }
  ```

  Custom gateway handlers that override `onResponse` or `onError` can call `options.deduplicateResponse(request, reply, res)` and `options.deduplicateError(reply, error)` to keep duplicate requests coordinated. See [Request Deduplication](./deduplication.md#custom-gateway-handlers) for examples.

- **`wrappingHandler`** (`string`) - Path to a module that wraps the complete proxy pipeline for each request. It is
  configured independently from `handler`, and can be used with or without a custom inner handler. Relative paths are
  resolved from the application root. The module exports either a named `handler` function or a default function;
  the default function takes precedence when both are present.

  ```json
  {
    "gateway": {
      "handler": "./proxy-handler.js",
      "wrappingHandler": "./proxy-wrapper.js"
    }
  }
  ```

  The wrapper receives `(context, request, reply, destination, options)`. `context.next` delegates to the existing
  proxy pipeline with the same four arguments as a regular handler. Without a custom inner handler, forwarding uses
  `reply.from`. The wrapper can return a promise.

  ```js
  export default function ({ next, send }, request, reply, destination, options) {
    return next(request, reply, destination, options)
  }
  ```

  `context.send(request, reply, stream)` uses the gateway's native output path, including compression configuration and the
  application's compression opt-out. A wrapper that starts output before delegating can therefore use the same output
  policy without importing private gateway modules.

  Wrappers that own the response body can import `kGatewayProxyResponseHandler` from `@platformatic/gateway` and set
  `reply[kGatewayProxyResponseHandler] = { onResponse(response) { /* consume response.stream */ } }` before delegating.
  The response handler receives `{ statusCode, headers, stream }` for each client response. Its
  metadata describes the upstream bytes, not an already-started client response. The gateway completes its original
  tracing callback but does not send the body again or replace an already-started reply's status or headers.

  `headers` holds the upstream headers without those that describe the connection to the upstream: `Connection`,
  `Keep-Alive`, `Proxy-Connection`, `TE`, `Transfer-Encoding`, `Upgrade` and the headers that `Connection` names.

  The response handler owns consuming or destroying its per-client stream, including after cancellation. Its callback is not
  awaited. A wrapper must preserve and invoke original `options.onResponse`/`options.onError` callbacks when overriding
  them. With a response handler installed, the standard gateway error handler logs but does not send again: the wrapper must
  terminate its own output on error. Custom application `onError` handlers still run and must honor the same ownership.
  Merely installing a response handler does not send a response or copy headers; the wrapper owns that decision.

- **`compression`** (`boolean`, `string` or `object`) - Compresses the responses of the proxied applications with brotli or gzip. It is off by default. It can be `true`, a string such as an environment placeholder (anything but `"false"` enables it), or an object with the following options:

  - **`enabled`** (`boolean`, `string` or `object`) - Whether compression is enabled, with the same values as the `enabled` of a Runtime application, including booleans by environment such as `{ "development": false }`. Default: `true`.
  - **`encodings`** (`array of string`) - The encodings to offer, in order of preference, among `br`, `gzip` and `deflate`. Default: `["br", "gzip"]`.
  - **`brotli.quality`** (`number`) - The brotli quality, from `0` to `11`. Default: `4`, which compresses better than gzip at a lower CPU cost. Higher values save only a few more bytes for much more CPU.
  - **`gzip.level`** (`number`) - The gzip and deflate level, from `-1` to `9`. Default: `6`.
  - **`threshold`** (`number`) - Responses whose `Content-Length` is smaller than this number of bytes are sent uncompressed. Default: `1024`.
  - **`exclude`** (`array of string`) - Paths whose responses are never compressed, for instance routes already compressed by a CDN. A `*` matches any sequence of characters, so `/assets/*` excludes everything under `/assets/`. The query string is not considered.

  The compression runs in the gateway workers. The gateway asks the applications of the Runtime for uncompressed responses, by sending them `Accept-Encoding: identity`, so a response is compressed once, by the gateway, with the best encoding the client accepts. There is no need to disable the compression of the applications, for instance the `compress` option of Next.js. Applications outside the Runtime receive the `Accept-Encoding` of the client.

  Streamed responses stay progressive: whenever the application pauses between two parts of a response, for instance between the shell and the Suspense chunks of a Next.js page, the gateway flushes what it has compressed so far, so each part reaches the client as soon as it is produced.

  A response is not compressed when the client does not accept any of the configured encodings, when it is already encoded, when its `Cache-Control` contains `no-transform`, when its type is not compressible (for instance, images), when it is a partial (`206`) response, or when it is a response to a `HEAD` request. Responses which can be compressed carry `Vary: Accept-Encoding`, even when a client gets them uncompressed.

  ```json
  {
    "gateway": {
      "compression": {
        "brotli": { "quality": 4 },
        "exclude": ["/static/*"]
      },
      "applications": [{ "id": "frontend" }]
    }
  }
  ```

- **`passthroughContentTypes`** (`array`) - An array of content types that should be passed through without parsing to enable proxying. This is useful for handling multipart forms, binary data, or other content types that need to be forwarded to backend services without modification. Default is `['multipart/form-data', 'application/octet-stream']`. The body of a request of one of these content types is not validated against the request body schema of its operation, since the gateway does not parse it: the backend service validates it. The parameters of the request are still validated, and the composed OpenAPI document keeps the request body as the service describes it.

  ```json title="Example JSON object"
  {
    "gateway": {
      "passthroughContentTypes": ["multipart/form-data", "application/octet-stream", "application/custom-binary"]
    }
  }
  ```

### OpenAPI

- **`url`** (`string`) - A path of the route that exposes the OpenAPI specification. If an application is a Platformatic Service or Platformatic DB, use `/documentation/json` as a value. Use this or `file` option to specify the OpenAPI specification.
- **`file`** (`string`) - A path to the OpenAPI specification file. Use this or `url` option to specify the OpenAPI specification.
- **`prefix`** (`string`) - A prefix for the OpenAPI specification. All application routes will be prefixed with this value.
- **`config`** (`string`) - A path to the OpenAPI configuration file. This file is used to customize the [OpenAPI](#openapi-configuration)specification.
- **`validation`** (`string`, default: `"full"`) - Whether the gateway validates incoming requests against the OpenAPI schema of the application before proxying them.
  - `"full"` compiles a validator for the body, params, querystring and headers of every documented operation and answers `400` at the gateway when a request does not match.
  - `"none"` compiles no validator. Requests that pass Fastify parsing are forwarded to the upstream application as they are, with no coercion of querystring or params values at the gateway. Use it when the upstream already validates its input: compiling a validator for every operation costs memory and boot time in every worker, which adds up in a gateway that composes many large specifications.

  The composed OpenAPI specification is the same in both modes. Deferring schema compilation to the first request belongs in Fastify core; see [fastify/fastify#6977](https://github.com/fastify/fastify/pull/6977). This option covers the gateway-specific case of not validating proxied requests at all, when validation is already performed by the upstream application.

  ```json
  {
    "gateway": {
      "applications": [
        {
          "id": "api",
          "origin": "http://127.0.0.1:3051",
          "openapi": {
            "url": "/documentation/json",
            "validation": "none"
          }
        }
      ]
    }
  }
  ```

### OpenAPI Configuration

The OpenAPI configuration file is a JSON file that is used to customize the OpenAPI specification. It supports the following options:

- **`ignore`** (`boolean`) - If `true`, the route will be ignored by the gateway.
  If you want to ignore a specific method, use the `ignore` option in the nested method object.

  ```json title="Example JSON object"
  {
    "paths": {
      "/users": {
        "ignore": true
      },
      "/users/{id}": {
        "get": { "ignore": true },
        "put": { "ignore": true }
      }
    }
  }
  ```

- **alias** (`string`) - Use it create an alias for the route path. Original route path will be ignored.

  ```json title="Example JSON object"
  {
    "paths": {
      "/users": {
        "alias": "/customers"
      }
    }
  }
  ```

- **`rename`** (`string`) - Use it to rename composed route response fields.
  Use json schema format to describe the response structure, this only for `200` response.

  ```json title="Example JSON object"
  {
    "paths": {
      "/users": {
        "responses": {
          "200": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "id": { "rename": "user_id" },
                "name": { "rename": "first_name" }
              }
            }
          }
        }
      }
    }
  }
  ```

  Composition of two remote applications:

  ```json title="Example JSON object"
  {
    "gateway": {
      "applications": [
        {
          "id": "auth-service",
          "origin": "https://auth-service.com",
          "openapi": {
            "url": "/documentation/json",
            "prefix": "auth"
          }
        },
        {
          "id": "payment-service",
          "origin": "https://payment-service.com",
          "openapi": {
            "file": "./schemas/payment-service.json"
          }
        }
      ],
      "refreshTimeout": 1000
    }
  }
  ```

  Composition of two local applications inside Platformatic Runtime:

  ```json title="Example JSON object"
  {
    "gateway": {
      "applications": [
        {
          "id": "auth-service",
          "openapi": {
            "url": "/documentation/json",
            "prefix": "auth"
          }
        },
        {
          "id": "payment-service",
          "openapi": {
            "file": "./schemas/payment-service.json"
          }
        }
      ],
      "refreshTimeout": 1000
    }
  }
  ```

### GraphQL

- **`host`** (`string`) - application host; if not specified, the `application.origin` is used.
- **`name`** (`string`) - name to identify the application. If not specified, the `application.origin` is used.
- **`graphqlEndpoint`** (`string`) - The graphql endpoint path, the default value is the common `'/graphql'`.
- **`composeEndpoint`** (`string`) - The endpoint to retrieve the introspection query from, default is `'/.well-known/graphql-composition'`. In case the endpoint is not available, a second call with introspection query will be sent to the `graphqlEndpoint`. Not used when `file` is set.
- **`file`** (`string`) - A path to a file containing the GraphQL schema of the application, as SDL. Relative paths are resolved from the location of the configuration file. When set, the schema is read from the file instead of being fetched from the application, so the Gateway can start while the application is not reachable; queries are still sent to the application `host` and `graphqlEndpoint`. The file is read once when the Gateway starts, and it is not fetched again when the Gateway polls the applications for changes (see `refreshTimeout`). The Gateway does not start if the file can not be read or does not contain a valid GraphQL schema.
- **`entities`** (`object`) - Configuration object for working with entities in this subgraph, the values are objects with the following schema:
  - **`resolver`** (`object`) - The resolver to retrieve a list of objects - should return a list - and should accept as an arguments a list of primary keys or foreign keys.
    - **`name`** (`string`, **required**) - The name of the resolver.
    - **`argsAdapter (partialResults)`** (`function` or `string`) - The function invoked with a subset of the result of the initial query, where `partialResults` is an array of the parent node. It should return an object to be used as argument for `resolver` query. Can be a function or a [metaline](https://github.com/platformatic/metaline) string.
      **Default:** if missing, the `defaultArgsAdapter` function will be used; if that is missing too, a [generic one](https://github.com/platformatic/graphql-composer/blob/main/lib/utils.js) will be used.
    - **`partialResults`** (`function` or `string`) - The function to adapt the subset of the result to be passed to `argsAdapter` - usually is needed only on resolvers of `fkeys` and `many`. Can be a function or a [metaline](https://github.com/platformatic/metaline) string.
  - **`pkey`** (`string`, **required**) - The primary key field to identify the entity.
  - **`fkeys`** (`array of objects`) an array to describe the foreign keys of the entities, for example `fkeys: [{ type: 'Author', field: 'authorId' }]`.
    - **`type`** (`string`, **required**) - The entity type the foreign key is referred to.
    - **`field`** (`string`) - The foreign key field.
    - **`as`** (`string`) - When using `addEntitiesResolvers`, it defines the name of the foreign entity as a field of the current one, as a single type.
    - **`pkey`** (`string`) - The primary key of the foreign entity.
    - **`subgraph`** (`string`) - The subgraph name of the foreign entity, where the resolver is located; if missing is intended the self.
    - **`resolver`** (object) - The resolver definition to query the foreign entity, same structure as `entity.resolver`.
  - **`many`** (`array of objects`) - Describe a 1-to-many relation - the reverse of the foreign key.
    - **`type`** (`string`, **required**) - The entity type where the entity is a foreign key.
    - **`fkey`** (`string`, **required**) - The foreign key field in the referred entity.
    - **`as`** (`string`, **required**) - When using `addEntitiesResolvers`, it defines the name of the relation as a field of the current one, as a list.
    - **`pkey`** (`string`) - The primary key of the referred entity.
    - **`subgraph`** (`string`) - The subgraph name of the referred entity, where the resolver is located; if missing is intended the self.
    - **`resolver`** (`object`, **required**) - The resolver definition to query the referred entity, same structure as `entity.resolver`.

Composition of a GraphQL application from its schema file, along with a GraphQL application whose schema is fetched from the application:

```json title="Example JSON object"
{
  "gateway": {
    "applications": [
      {
        "id": "books",
        "origin": "https://books-service.com",
        "graphql": {
          "graphqlEndpoint": "/graphql",
          "file": "./schemas/books.graphql"
        }
      },
      {
        "id": "reviews",
        "origin": "https://reviews-service.com",
        "graphql": true
      }
    ]
  }
}
```

## Configuration References

### `telemetry`

Telemetry involves the collection and analysis of data generated by the operations of applications. See our [telemetry documentation](../service/configuration.md#telemetry) for details on configuring telemetry for Platformatic Service.

### `watch`

The `watch` functionality helps in monitoring file changes and dynamically updating applications. Learn more at Platformatic Service [watch](../service/configuration.md#watch)

## Setting and Using ENV placeholders

Environment variable placeholders are used to securely inject runtime configurations. Learn how to [set](../service/configuration.md#setting-environment-variables) and [use](../service/configuration.md#environment-variable-placeholders) environment variable placeholders [documentation](../service/configuration.md).

### PLT_ROOT

The [PLT_ROOT](../service/configuration.md#plt_root) variable is used to configure relative path and is set to the directory containing the Service configuration file.

<Issues />
