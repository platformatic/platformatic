import Issues from '../../getting-started/issues.md';

## Supported File Formats

For detailed information on supported file formats and extensions, please visit our [Supported File Formats and Extensions](../../file-formats.md#supported-file-formats) page.

## Settings

Configuration settings containing sensitive data should be read from the
[environment](#environment-variables) rather than written into the file.

:::info
The `autoload` and `applications` settings can be used together, but at least one
of them must be provided. When the configuration file is parsed, `autoload`
configuration is translated into `applications` configuration.
:::

### `autoload`

The `autoload` configuration is intended to be used with monorepo applications.
`autoload` is an object with the following settings:

- **`path`** (**required**, `string`) - The path to a directory containing the
  applications to load. In a traditional monorepo application, this directory is
  typically named `packages`.
- **`exclude`** (`array` of `string`s) - Child directories inside `path` that
  should not be processed.
- **`mappings`** (`object`) - Each applicaiton is given an ID and is expected
  to have a Platformatic configuration file. By default, the ID is the
  application's `package.json` `name` with any npm scope stripped (`@acme/frontend`
  becomes `frontend`), or the directory name when the package declares no `name`.
  The configuration file is expected to be a well-known Platformatic configuration
  file. `mappings` can be used to override these default values.
  Supported properties are the same of entries in `application`, except `path`, `url`, and `gitBranch`.

  An id must be a legal DNS label — it matches `^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$` — since
  it is also the application's mesh hostname (`<id>.plt.local`). A derived id that is not (for
  example a directory or package name containing `_` or `.`) is a configuration error; use
  `mappings` to give that application a legal `id` explicitly.

### `preload`

The `preload` configuration is intended to be used to register
Application Performance Monitoring (APM) agents. `preload` should contain
a path or a list of paths pointing to a CommonJS or ES module that is loaded at the start of
the app worker thread.

### `scheduler`

Controls the initial state of scheduled jobs:

- **`autostart`** (boolean, default: `true`): whether newly registered jobs automatically start
  their local cron triggers. Set it to `false` when an external coordinator manages execution.

```js
scheduler: {
  autostart: false
}
```

With `autostart: false`, jobs are registered in a paused state before any local trigger starts.
This also applies to dynamically added jobs and jobs recreated after an application restart.
An explicit resume activates local scheduling for that job; externally requested executions remain
available while it is paused.

### `extensions`

While `preload` injects code in each application worker thread, `extensions` loads custom code
in the **runtime main thread**. Extensions can observe and control the whole runtime: they receive
the `Runtime` object and an ITC (Inter-Thread Communication) facade which allows them to register
custom commands that applications can invoke from their worker threads.

`extensions` can be a path, an object with `path`, `options`, and `build` properties, or an array of either:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  extensions: [
    {
      path: './runtime-extension.js',
      options: {
        bucket: process.env.S3_BUCKET ?? ''
      }
    }
  ]
})
```

Each file must export a setup function, which is invoked during the runtime initialization,
before any application is started. TypeScript files are supported out of the box via
[Node.js type stripping](https://nodejs.org/api/typescript.html#type-stripping).

Use `npm:package-name` or `npm:@scope/package-name/subpath` to load an installed package:

```js
extensions: [
  'npm:my-runtime-extension',
  { path: 'npm:@acme/extensions/monitoring', options: { region: 'eu' } }
]
```

Packages are resolved from the configuration root using Node.js `require.resolve` semantics,
including package exports and subpaths, then imported in the main thread. Both `configure` and
`setup` use the resolved file. This does not download or install packages; install them in the
project first. Unprefixed paths remain filesystem paths relative to the configuration root.

```js
export default async function setup ({ runtime, itc, sharedContext, logger, options, root, metrics, health }) {
  // React to runtime events
  runtime.on('application:worker:started', payload => {
    logger.info({ payload }, 'worker started')
  })

  // Publish state to every application worker
  await sharedContext.update({ reconciler: { ready: true } })

  // Register a custom command that applications can invoke via
  // getITC().send('acme:hello', payload)
  itc.handle('acme:hello', async payload => {
    return { hello: payload.name }
  })

  // Register main-thread metrics with the shared Runtime metrics pipeline
  const { client, registry } = metrics
  const jobs = new client.Gauge({
    name: 'acme_extension_jobs',
    help: 'Number of jobs tracked by the extension',
    registers: [registry]
  })
  jobs.set(0)

  // Contribute readiness/liveness checks and diagnostic routes on the health probes server
  health.registerReadinessCheck('dispatchable', async () => {
    return { status: true }
  })

  health.registerLivenessCheck('control-plane', async () => true)

  health.registerRoutes(async app => {
    app.get('/inventory', async () => ({ ok: true }))
  })

  return {
    async start () {
      // Invoked after applications are prepared, before they accept traffic.
      // Can add/start dynamic applications; Runtime will not start them again.
    },
    async stop () {
      // Invoked during shutdown after the entrypoint stops and before remaining
      // applications stop. Useful for control-plane handoff.
    },
    async close () {
      // Invoked when the runtime is closed, after all applications have stopped.
    }
  }
}
```

#### Configuring the runtime before initialization

An extension can also export an optional named `configure(config, context)` function:

```js
export async function configure (config, { root, options }) {
  config.env = { ...config.env, DEPLOYMENT_REGION: options.region }
}
```

Watt awaits these functions sequentially in declaration order in the main thread, after root
configuration evaluation and autoload expansion, but before loading application configurations
and constructing the `Runtime`. Each function mutates the configuration in place and sees changes
made by earlier extensions. `context` contains the configuration `root` and the extension's
`options` (an empty object by default); no runtime instance exists yet.

The application list is already expanded: changing `autoload` does not repeat discovery.
The extension list used for this phase is captured before the first hook runs.
Hook output is validated before application configuration loading. A rejected hook aborts loading
with `PLT_RUNTIME_FAILED_TO_LOAD_EXTENSION`, preserving the original error as its cause.
CommonJS exports and transpiled exports exposed through the default export are also supported.
During builds, only extensions declaring `build: true` participate, including in this phase.
`configure` runs during configuration loading, including explicit calls to `loadConfiguration`;
`setup` continues to run during `runtime.init()`.

#### How the setup function is resolved

The setup function can be exported either as the default export or as a named `setup` export, so
both of the following are valid:

```js
// Default export
export default async function setup (context) {}
```

```js
// Named export
export async function setup (context) {}
```

Extensions are also commonly shipped as CommonJS or as "faux ESM" modules, in which a transpiler or a
bundler puts the real exports on `module.exports` together with an `__esModule` marker. In those
modules Node.js exposes the whole `module.exports` object as the ESM default export, so the setup
function ends up one level deeper. Runtime transparently unwraps that extra level, which means all of
these work as well:

```js
// CommonJS, transpiled default export: module.exports.default is the setup function
exports.__esModule = true
exports.default = async function setup (context) {}
```

```js
// CommonJS, named setup export: module.exports.setup is the setup function
exports.setup = async function setup (context) {}
```

The resolution order is: the default export, the named `setup` export, then the same two properties
of the default export. The first one that is a function wins, so a module exporting both a default
function and a named `setup` function uses the default export. If none of them is a function, the
runtime fails to start with `PLT_RUNTIME_INVALID_EXTENSION`.

The setup function receives a context object with the following properties:

- **`runtime`** - The [Runtime](./programmatic.md) instance. It is an `EventEmitter`, so extensions can
  subscribe to all [runtime events](./programmatic.md#events) and invoke any public method, including
  application and worker introspection (`getApplications()`, `getWorkers()`), application configuration and
  environment (`getApplicationConfig(id)`, `getApplicationEnv(id)`), and metrics (`getMetrics()`).
- **`itc`** - A facade over the runtime ITC:
  - **`handle(name, handler)`** - Registers a custom command invocable from any application via
    the [ITC API](./globals.md#communicating-with-runtime-extensions) returned by `getITC()` from
    `@platformatic/globals`. The name must not clash with the commands reserved by the runtime or
    with a command registered by another extension.
  - **`send(target, name, payload)`** - Sends a request to a worker and awaits its response. `target` is
    an application ID (a worker is chosen in round-robin) or `application:worker-index` for a specific worker.
  - **`notify(target, name, payload)`** - Sends a fire-and-forget notification. When `target` is an
    application ID, all its running workers are notified; use `application:worker-index` to target a
    specific worker. Workers receive notifications via `getITC().on(name, handler)`.
- **`sharedContext`** - The shared context API used by application workers. `get()` synchronously returns a
  snapshot of the current context in main-thread extensions. `update(update, options?)` merges `update` into
  the context and broadcasts the result to every running worker; pass `{ overwrite: true }` to replace the
  context instead. Newly started workers receive the latest context. Use `update()` rather than mutating the
  object returned by `get()`.
- **`logger`** - A child of the runtime logger.
- **`options`** - The `options` object specified in the configuration, if any.
- **`root`** - The runtime project root directory.
- **`metrics`** - A per-extension Prometheus client and registry:
  - **`client`** - The `@platformatic/prom-client` module (same client used by application workers).
  - **`registry`** - A dedicated `Registry` for this extension. Metrics registered here appear once in
    `Runtime.getMetrics()`, the management metrics API, and the existing `/metrics` endpoint. They are
    **not** duplicated per application worker.

  **Label behavior:** extension metrics are main-thread metrics. Runtime never invents a `workerId` or
  application ID label for them. Only static labels from the runtime `metrics.labels` configuration are
  applied (the configured application label name is omitted, same as process-level metrics). Extensions
  that need application- or worker-specific labels must set them explicitly when creating metrics.

  Metric family names must be unique across extensions and must not collide with runtime process metrics,
  restart metrics, or application worker metrics. Collisions fail with
  `PLT_RUNTIME_METRIC_FAMILY_COLLISION`, identifying the extension and metric family. The registry is
  cleared when the extension closes (including partial startup failures).
- **`health`** - API for contributing readiness/liveness checks and diagnostic routes on Watt's health
  probes server (the metrics server when probes are shared with it, or the dedicated health probes
  server when configured separately):
  - **`registerReadinessCheck(name, check)`** - Registers a named check that participates in `/ready`.
    Check names must be unique across extensions. The check may return a boolean or
    `{ status, statusCode?, body? }`. Rejected, timed-out, or malformed checks fail closed. Timeouts
    use the configured health checks timeout. **Readiness-only failures do not fail `/status`**
    (liveness), so a temporary control-plane condition can stop traffic without triggering a pod
    restart loop. Returns an unregister function.
  - **`registerLivenessCheck(name, check)`** - Same contract as readiness, but the check participates
    in `/status`. Returns an unregister function.
  - **`registerRoutes(plugin)`** - Registers a Fastify plugin on the health probes server before it
    starts listening. Works for shared and separate probe servers. Route collisions fail startup with
    a coded error identifying the extension and route. Returns an unregister function that disables
    the routes. Closing the extension removes its checks and routes.

The setup function can optionally return an object with awaited lifecycle hooks:

- **`preBuild(context)`** - Called before an application capability is built. `context` contains
  `applicationId` and the absolute `applicationPath`.
- **`onBuild(context, build)`** - Wraps the application capability build. Call and await `build()` to
  continue the build. The hook may perform work immediately before and after it, or omit the call to
  replace the capability build. Its return value becomes the build result.
- **`postBuild(context, result)`** - Called after a successful application build with the final result
  returned by the `onBuild` hook chain.
- **`start()`** - Called once applications have been prepared and registered, and **before** the
  originally configured applications start accepting traffic. Runtime awaits every extension `start`
  hook. An extension may add and start dynamic applications here; those applications are excluded from
  the normal startup pass so they are not started twice. Runtime does not report `started` until
  extension and application startup complete. If a later extension or application fails, Runtime stops
  and closes already-started extensions during cleanup.
- **`stop()`** - Called during shutdown **after** the entrypoint has been stopped and **before** the
  remaining applications stop. Runtime awaits every extension `stop` hook so control-plane extensions
  can settle work and hand off state.
- **`close()`** - Called when the runtime is being closed, after applications have stopped. The
  extension metrics registry is cleared after `close`.

When multiple extensions are configured, they are set up and started in registration order.
`preBuild` runs in registration order. `onBuild` hooks are nested middleware with the first registered
extension outermost. `postBuild`, `stop`, and `close` run in reverse registration order. Each of `stop`
and `close` is invoked at most once per Runtime life, including repeated `stop`/`close` calls and
failed-start cleanup paths. Existing extensions that only return `close()` keep their previous
behavior. Health checks and routes registered by an extension are cleaned up with it.

Listening to Runtime `EventEmitter` events is not a substitute for these hooks: `emit()` does not await
asynchronous listeners. Lifecycle ordering is enforced by Runtime itself so it covers signal handling,
internal failure cleanup, and future lifecycle entry points.

Extensions are not loaded when building applications unless their object configuration explicitly
sets `"build": true`. Build-enabled extensions are set up before application workers are created,
receive the build hooks above for every application, and are closed when the build Runtime closes.
Their `start` and `stop` hooks are not called during a build.

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  extensions: [
    {
      path: './build-extension.js',
      build: true
    }
  ]
})
```

For a complete worked example — enabling continuous profiling on every worker when it starts (or is
restarted) and shipping the captured profiles — see the
[Capture Flamegraphs on Health Events](../../guides/capture-flamegraphs-on-health-events.md) guide.

### `applications`

`applications` is an array of objects that defines the applications managed by the
runtime — it is the only key for this; there is no `web` or `services` alias. Each application
object supports the following settings:

- **`id`** (**required**, `string`) - A unique identifier for the application.
- **`enabled`** (`boolean`, `string` or `object`) - If `false`, the application
  is disabled and will not be loaded by the runtime. It can also be an object where
  each key is a mode name and each value is a boolean. If the current
  mode does not match any key, the application is enabled. Default: `true`.

  This position reads a string, and reads it as *anything but `'false'` is true* — so
  `enabled: process.env.PLT_API_ENABLED` works and needs no comparison. Note that this
  is particular to this setting: `tracing.enabled` next to it is compared against the
  boolean `false`, where the string `'false'` does not disable anything.
- **`path`** (**required**, `string`) - The path to the directory containing
  the application. It can be omitted if `url` is provided.
- **`url`** (**required**, `string`) - The URL of the application remote GIT repository, if it is a remote application. It can be omitted if `path` is provided. You can specify a branch using the URL fragment syntax: `https://github.com/user/repo.git#branch-name`.
- **`module`** (`string`) - The installed npm package that implements the application. When specified, `path` is also required and is used as the writable application root. The package itself is resolved from the Watt project's dependencies and is not modified by the runtime.
- **`gitBranch`** (`string`) - The branch of the application to resolve. Takes precedence over the branch specified in the URL fragment.
- **`config`** (`object`) - The application's own configuration, inline: what a capability factory
  returns, or a plain object naming its `module`. An application that has its own `watt.config.*`
  needs nothing here.
- **`reuseTcpPorts`**: Enable the use of the [`reusePort`](https://nodejs.org/dist/latest/docs/api/net.html#serverlistenoptions-callback) option whenever any TCP server starts listening on a port. The default is `true`. The values specified here overrides the values specified in the runtime.
- **`workers`** - The number of workers to start for this application. In development mode this value is ignored and hardcoded to `1`. This can be specified as:
  - **`integer`** - A fixed number of workers
  - **`object`** - Advanced worker configuration with the following properties:
    - **`static`** (`integer`) - Fixed worker count when dynamic scaling is disabled (minimum 1). Set `dynamic: false` to disable inherited scaling. When dynamic scaling is enabled, `static` is ignored and the initial count comes from `initial`.
    - **`dynamic`** (`boolean`) - Enable dynamic worker scaling. This is only meaningful when set to `false` to disable dynamic scaling for this application.
    - **`initial`** (`integer`) - Number of workers to start with when using dynamic scaling, kept between `minimum` and `maximum`. Default: `minimum`
    - **`minimum`** (`integer`) - Minimum number of workers when using dynamic scaling
    - **`maximum`** (`integer`) - Maximum number of workers when using dynamic scaling
    - **`priority`** (`number`) - Priority of the application when using dynamic scaling, higher is more important. Applications with a higher priority get workers first and, if there is no room for a new worker, take them from the applications with a lower priority. See [Application priorities](../../guides/dynamic-workers.md#application-priorities). Default: `0`
- **`health`** (object): Configures the health check and low-level resource defaults for each worker of the application. It supports all the properties also supported in the runtime [health](#health) property. The values specified here override the values specified in the runtime.
- **`arguments`** (`array` of `string`s) - The arguments to pass to the application. They will be available in `process.argv`.
- **`envfile`** (`string`) - The path to an `.env` file to load for the application, resolved relative to the application's own directory. By default, the `.env` file is loaded from the application directory. Naming a file that does not exist is an error. Not valid on an entry that also carries an inline `config` — that application has no separate per-app evaluation step for `envfile` to apply to.
- **`env`** (`object`) - An object containing environment variables to set for the application. Values set here takes precedence over values set in the `envfile`.
- **`sourceMaps`** (`boolean`) - If `true`, source maps are enabled for the application. Default: `false`.
- **`packageManager`** (`string`) - The package manager to use when using the `install-dependencies` or the `resolve` commands of `wattpm-utils`. Default is to autodetect it, unless it is specified via command line.
- **`preload`** (`string` or `array` of `string`s): A file or a list of files to load before the application code.
- **`nodeOptions`** (`string`): The `NODE_OPTIONS` to apply to the application. These options are appended to any existing option.
- **`execArgv`** (`array` of `string`s): Additional arguments to pass to application worker threads via the `execArgv` option. These arguments are passed to the Node.js executable when creating worker threads. See [Node.js Worker Threads documentation](https://nodejs.org/dist/latest/docs/api/worker_threads.html#new-workerfilename-options) for more information. Note that `execArgv` options are automatically inherited by any child worker threads created by the application.
  For a complete example of early per-worker tracer initialization, see [Datadog tracing with multiple applications and workers](../../guides/datadog.md).
- **`permissions`** (`object`): Configure application-level security permissions to restrict file system access. Supported properties are:
  - **`fs`**:
    - **`read`** (`array` of `string`s): Array of file system paths the application is permitted to read from. Uses the same syntax as Node.js [--allow-fs-read](https://nodejs.org/dist/latest/docs/api/cli.html#--allow-fs-read).
    - **`write`** (`array` of `string`s): Array of file system paths the application is permitted to write to. Uses the same syntax as Node.js [--allow-fs-write](https://nodejs.org/dist/latest/docs/api/cli.html#--allow-fs-write).

  When filesystem permissions are enabled, certain paths are automatically added to maintain application functionality:
  - The current Watt project's `node_modules` directory
  - The application's own `node_modules` directory
  - Any `node_modules` directories found in parent directories of the runtime path

  The security permissions are based on Node.js permission model and therefore the application will have restricted access to native modules, child processes, worker threads, the inspector protocol, and WASI.
  See the [Node.js Permission Model Constraints](https://nodejs.org/dist/latest/docs/api/permissions.html#permission-model-constraints) for complete details.

- **`dependencies`** (`array` of `string`s): A list of applications that must be started before attempting to start the current application. Note that the runtime will not perform any attempt to detect or solve dependencies cycles.
- **`management`** (`boolean` or `object`): Grants the application access to runtime management operations via the ITC (Inter-Thread Communication) channel. See the [management](#management) section for details.
- **`tracing`** (`object`): containing an `instrumentations` array to optionally configure additional OpenTelemetry
  intrumentations per application, e.g.:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [
    {
      id: 'api',
      path: './services/api',
      tracing: {
        instrumentations: [
          '@opentelemetry/instrumentation-express'
        ]
      }
    }
  ]
})
```

It's possible to specify the name of the export of the instrumentation and/or the options:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [
    {
      id: 'api',
      path: './services/api',
      tracing: {
        instrumentations: [
          {
            package: '@opentelemetry/instrumentation-express',
            exportName: 'ExpressInstrumentation',
            options: {}
          }
        ]
      }
    }
  ]
})
```

It's also possible to disable the instrumentation by setting the `enabled` property to `false`. It is
a boolean, and there is no coercion — the string `'false'` is not `false`, so read the variable and
compare:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [
    {
      id: 'api',
      path: './services/api',
      tracing: {
        enabled: process.env.PLT_TELEMETRY_ENABLED === 'true',
        instrumentations: [{ package: '@opentelemetry/instrumentation-express' }]
      }
    }
  ]
})
```

### `env`

An object containing environment variables to set for all applications in the
runtime. Any environment variables set in the `env` object will be merged with
the environment variables set in the `envfile` and `env` properties of each
application, with application-level environment variables taking precedence.

A variable already set in the real process environment always wins over an `env` block, at either
level — a block sets a default for a variable that isn't already there, it does not override one
that is. This follows the same convention as env files: only the real environment is authoritative
over everything.

### `envfile`

**Removed at the root.** Env files are discovered rather than named: every directory from the
configuration file's own up to the project root contributes its `.env`, nearest first. An individual
application entry may still set `envfile` to replace that set for itself.

### `strictEnv`

**Removed.** It controlled what happened when a `{PLT_*}` placeholder referenced an unset
variable, and there are no placeholders — a configuration file reads `process.env` itself, so an
unset variable is `undefined` and what happens next is written in the file:

```ts config env=PLT_BASE_PATH=/api
import { createWattConfig } from 'wattpm'

function requiredEnv (name: string): string {
  const value = process.env[name]

  if (!value) {
    throw new Error(`${name} is required but is not set`)
  }

  return value
}

export default createWattConfig({
  autoload: { path: 'web' },
  basePath: requiredEnv('PLT_BASE_PATH')
})
```

That is the `strictEnv: true` behaviour, per setting rather than per configuration — which is what
makes it possible to require one variable and default another.

### `sourceMaps`

If `true`, source maps are enabled for all applications. Default: `false`. This setting can be overridden at the application level.

### `resolvedApplicationsBasePath`

The base path, relative to the configuration file, where resolved remote applications are stored.
Each is saved in `<resolvedApplicationsBasePath>/<id>`. Default: `external`.

### Capability `server` configuration

The Runtime and Watt root configuration no longer provide `entrypoint` or `server` settings. Configure listeners in each capability's own configuration file instead. A capability-local `server` object controls its hostname, port, HTTPS, and backlog; it is not an `applications[]` descriptor option.

The capability-local `server` object also accepts **`keepAliveTimeout`** and **`headersTimeout`** (non-negative integers in milliseconds). `keepAliveTimeout` controls how long an idle keep-alive connection remains open; behind a load balancer, set it higher than the load balancer idle timeout to avoid `502` errors. `headersTimeout` controls how long the server waits for complete request headers and should be greater than `keepAliveTimeout`. When omitted, the framework or Node.js defaults are preserved.

Runtime does not choose ports, write port environment variables, or rewrite listener options. Managed capabilities start their own listeners only when their capability configuration defines `server.port`; a value of `0` requests an ephemeral port. Custom commands and black-box Node.js applications decide whether to call `listen()` themselves.

### `workers`

Configures the default number of workers to start per each application. Applications can override `static`, `dynamic`, `minimum`, `maximum`, `eluThreshold`, and `heapThresholdMb`, and set their own `initial` and `priority`; all other worker settings are configured at the runtime level.

This can be specified as:

- **`integer`** - A fixed number of workers (minimum 1)
- **`object`** - Advanced worker configuration with the following properties:
  - **`static`** (`integer`) - Fixed worker count when dynamic scaling is disabled (minimum 1). Set `dynamic: false` to disable inherited scaling. When dynamic scaling is enabled, `static` is ignored and the initial count comes from the `initial` property of each application, or from `minimum` (default `1`).
  - **`dynamic`** (`boolean`) - Enable dynamic worker scaling (default: `false`). The dynamic worker scaler automatically adjusts the number of workers for each application based on health metrics. It can be overridden at the application level.
  - **`minimum`** (`integer`) - The minimum number of workers that can be used for each application. Default: `1`.
  - **`maximum`** (`integer`) - The maximum number of workers that can be used for each application. Default: `total`.
  - **`total`** (`integer`) - The maximum number of workers that can be used for _all_ applications. Default: `os.availableParallelism()` (typically the number of CPU cores).
  - **`maxMemory`** (`number`) - The maximum total memory in bytes that can be used by all workers. Default: 90% of the system's total memory, leaving at least 100 MB free.


  - **`eluThreshold`** (`number`) - Per-worker ELU overload threshold (0-1). Default: `0.8`.
  - **`heapThresholdMb`** (`number`) - Per-worker heap threshold in MB. If absent, heap measurements remain available for scale-up memory checks, but do not produce scaling recommendations.
  - **`processIntervalMs`** (`number`) - How often the algorithm runs in milliseconds. Default: `10000`.
  - **`maxScaleUpStep`** (`integer`, minimum `1`) - Maximum extra workers requested for the selected application per processing run. Default: `1`. Increase only when the application and container have enough spare resources for the additional startup work.
  - **`redistributionMs`** (`number`) - Expected time in ms for a new worker to absorb its share of load. Default: `10000`.

  - **`alphaUp`** (`number`) - Holt level smoothing factor for upward movement (0-1). Default: `0.2`.
  - **`alphaDown`** (`number`) - Holt level smoothing factor for downward movement (0-1). Default: `0.1`.
  - **`betaUp`** (`number`) - Holt trend smoothing factor for upward movement (0-1). Default: `0.1`.
  - **`betaDown`** (`number`) - Holt trend smoothing factor for downward movement (0-1). Default: `0.1`.
  - **`cooldowns`** (`object`) - Cooldown durations, tracked independently for each application:
    - **`scaleUpAfterScaleUpMs`** (`number`) - Default: `5000`.
    - **`scaleUpAfterScaleDownMs`** (`number`) - Default: `5000`.
    - **`scaleDownAfterScaleUpMs`** (`number`) - Default: `30000`.
    - **`scaleDownAfterScaleDownMs`** (`number`) - Default: `20000`.

This value is hardcoded to `1` if the runtime is running in development mode.

Multiple workers can listen on the same port only when the [`reusePort`](https://nodejs.org/dist/latest/docs/api/net.html#serverlistenoptions-callback) feature is available in the OS (see [`reuseTcpPorts`](#reusetcpports)). When it is not (for instance on macOS and Windows), an application configured to listen on a fixed `server.port` is started with a single worker (and dynamic scaling is disabled for it) with a warning, unless its capability configuration sets `server.portAssignment` to `perWorkerIncrement`, in which case each worker listens on its own port.

### `workersRestartDelay`

Configures the amount of milliseconds to wait before replacing another worker of an application during a restart.

### `gracefulShutdown`

Configures the amount of milliseconds to wait before forcefully killing an application or the runtime.

The object supports the following settings:

- **`application`** (`number`) - The graceful shutdown timeout for an application. Default: `10000` (ten seconds).
- **`runtime`** (`number`) - The graceful shutdown timeout for the entire runtime. Default: `30000` (thirty seconds).

### `watch`

An optional boolean, set to default `false`, indicating if hot reloading should
be enabled for the runtime. If this value is set to `false`, it will disable
hot reloading for any applications managed by the runtime. If this value is
`true`, then hot reloading for individual applications is managed by the
configuration of that application.

Note that `watch` should be enabled for each individual application in the runtime.

:::warning
While hot reloading is useful for development, it is not recommended for use in production.
:::

### `startTimeout`

The number of milliseconds to wait before considering an application as failed to start. Default: `30000`.

### `restartOnError`

The number of milliseconds to wait before attempting to restart an application that unexpectedly exit.

If not specified or set to `true`, the default value is `5000`, set to `0` or `false` to disable.

Any value smaller than `10` will cause immediate restart of the application.

This setting is ignored in production, where applications are always restarted immediately.

A worker can also fail to start while it replaces another one, for instance during `restartApplication()` or after a failed health check. When the old worker was already stopped at that point, the operation that asked for the replacement fails with the error of the failed start. If `restartOnError` is greater than zero, the runtime then starts another worker in the background, after waiting that number of milliseconds, and repeats that up to five more times, as when a worker crashes while it starts. The old worker is stopped first for an application that cannot reuse its TCP port (`reuseTcpPorts` set to `false`, or a platform without port reuse, like macOS and Windows). An application that gives up emits `application:worker:start:failed` after its last failed start.

### `exitOnUnhandledErrors`

When enabled (default), Platformatic automatically installs error handlers for [`uncaughtException`](https://nodejs.org/api/process.html#event-uncaughtexception) and [`unhandledRejection`](https://nodejs.org/api/process.html#event-unhandledrejection) events on each worker process. These handlers will automatically restart the affected worker when such errors occur.

If application code installs its own listeners for these events, Platformatic tracks them, removes them from `process`, and invokes them before terminating the worker. This keeps Platformatic in control of the shutdown while still allowing error reporting tools to observe fatal errors.

Set this to `true` to terminate the worker after `100` milliseconds. Set this to a positive number to use that number of milliseconds instead.

Setting this to `false`, `0`, or a negative number disables the automatic error handling, making you responsible for implementing proper error handling in your application code.

### `health`

Configures per-worker health checks and low-level worker resource defaults. Health checks are enabled only if `restartOnError` is greater than zero; `bufferPoolSize` and `defaultHighWaterMark` are applied during worker startup regardless.

The object supports the following settings:

- `enabled` (`boolean`): If to enable the health check. Default: `true`.
- `interval` (`number`): The interval between checks in milliseconds. Default: `30000`.
- `gracePeriod` (`number`): How long after the application started before starting to perform health checks. Default: `30000`.
- `maxUnhealthyChecks` (`number`): The number of consecutive failed checks before killing the worker. Default: `10`.
- `maxELU` (`number`): The maximum allowed Event Loop Utilization. The value must be a percentage between `0` and `1`. Default: `0.99`.
- `maxELULogLevel` (`string`): The log level for messages reporting that `maxELU` was exceeded. Accepts `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent` to suppress the message. Default: `error`.
- `maxEventLoopDelay` (`number`): The maximum allowed event loop delay in milliseconds. When set, each worker samples its own event loop delay (via `perf_hooks.monitorEventLoopDelay`) and reports it once per second as an `eventLoopDelay` health signal; a worker whose maximum delay over a check window exceeds this value counts as unhealthy. This catches long individual stalls at low average utilization (a 150ms synchronous stall each second is an ELU of just 0.15), which are invisible to `maxELU`. Disabled by default.
- `maxEventLoopDelayP99` (`number`): The maximum allowed p99 event loop delay in milliseconds. Same mechanism as `maxEventLoopDelay`, but evaluated against the worst per-second p99 reported over the check window instead of the absolute maximum, so single outlier stalls are smoothed out. Either option activates the sampler; they can be combined. Disabled by default.
- `maxHeapUsed` (`number`): The maximum allowed memory utilization. The value must be a percentage between `0` and `1`. Default: `0.99`.
- `maxHeapUsedLogLevel` (`string`): The log level for messages reporting that `maxHeapUsed` was exceeded. Accepts `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent` to suppress the message. Default: `error`.
- `maxHeapTotal` (`number` or `string`): The maximum allowed memory allocatable by the process. The value must be an amount in bytes, in bytes or in memory units. Default: `4GB`.
- `maxYoungGeneration`(`number` or `string`): The maximum amount of memory that can be used by the young generation. The value must be an amount in bytes, in bytes or in memory units. Default: `128MB`
- `codeRangeSize` (`number` or `string`): The maximum amount of memory that can be used for code range (compiled code). The value must be an amount in bytes or in memory units. Default: `268435456` (256MB).
- `bufferPoolSize` (`number` or `string`): Sets Node.js [`Buffer.poolSize`](https://nodejs.org/api/buffer.html#static-property-bufferpoolsize) for each application worker. The value must be an amount in bytes or in memory units. Default: `262144` (256KB).
- `defaultHighWaterMark` (`number` or `string`): Sets the default high water mark for byte streams via Node.js [`stream.setDefaultHighWaterMark(false, value)`](https://nodejs.org/api/stream.html#streamsetdefaulthighwatermarkobjectmode-value). The value must be an amount in bytes or in memory units. Default: `262144` (256KB).

`bufferPoolSize` is intentionally larger than the Node.js default and should be treated as an aggressive server-oriented default. Node.js pools [`Buffer.allocUnsafe()`](https://nodejs.org/api/buffer.html#static-method-bufferallocunsafesize) allocations only when `size < (Buffer.poolSize >>> 1)`, so the 256KB default serves allocations smaller than 128KB from the pool. This covers common server allocation sizes such as HTTP parser buffers, stream chunks, and small file reads in the 4KB-64KB range, reducing allocator work and Worker-thread contention. The trade-off is one larger pool per worker/realm, and RSS can stay higher while pooled slices are retained; lower this value for memory-constrained deployments.

`maxELULogLevel` and `maxHeapUsedLogLevel` can also be overridden in each application's `health` configuration. They only control threshold messages: health checks, worker replacement, and replacement error logs remain unchanged, including when either level is `silent`.

### `healthProbes`

Enables the Kubernetes readiness and liveness probe endpoints. It can be a boolean, a string, or an object. Default: `true`.

If `healthProbes` is `true`, unset, or a string, the probe endpoints are installed on the Prometheus server. Individual probe endpoints can still be configured with `metrics.readiness` and `metrics.liveness`.

Set this to `false` to disable both probe endpoints globally.

Use an object to configure the health probes server. Health probes are exposed on a standalone server only when the resolved `hostname` and `port` differ from the Prometheus server. Otherwise, they are installed on the Prometheus server.

- **`enabled`** (`boolean` or `string`). Enables the health probe endpoints. Default: `true`.
- **`hostname`** (`string`). The hostname where the health probes server will be listening. Default: `0.0.0.0`.
- **`port`** (`number` or `string`). The port where the health probes server will be listening. Default: `9090`.
- **`readiness`** (`object` or `boolean`). Optional readiness endpoint configuration. If omitted, `metrics.readiness` is used when present.
- **`liveness`** (`object` or `boolean`). Optional liveness endpoint configuration. If omitted, `metrics.liveness` is used when present.

```ts config title="Example health probes on a standalone server"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  metrics: {
    hostname: '0.0.0.0',
    port: 9090
  },
  healthProbes: {
    hostname: '0.0.0.0',
    port: 9091,
    readiness: {
      endpoint: '/health'
    },
    liveness: {
      endpoint: '/live'
    }
  }
})
```

### `tracing`

[Open Telemetry](https://opentelemetry.io/) is optionally supported with these settings:

:::note
The `TracerProvider` is registered globally, so the tracers obtained through the OpenTelemetry API (`trace.getTracer()`) export their spans with these settings.
If another `TracerProvider` is already registered, for instance by an observability product, it is never replaced: the `exporter` and `sampler` settings are ignored and the spans are sent to that provider. See [Using the SDK Together with the Built-in Telemetry](../../guides/opentelemetry-sdk-setup.md#using-the-sdk-together-with-the-built-in-telemetry).
:::

- **`applicationName`** (**required**, `string`) — Name of the application as will be reported in open telemetry. In the `runtime` case, the name of the applications as reported in traces is `${applicationName}-${applicationId}`, where `applicationId` is the id of the application in the runtime.
- **`version`** (`string`) — Optional version (free form)
- **`skip`** (`array`). Optional list of operations to skip when exporting telemetry defined `object` with properties:
  - `method`: GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS, TRACE
  - `path`. e.g.: `/documentation/json`
- **`exporter`** (`object` or `array`) — Exporter configuration. If not defined, the exporter defaults to `console`. If an array of objects is configured, every object must be a valid exporter object. The exporter object has the following properties:
  - **`type`** (`string`) — Exporter type. Supported values are `console`, `otlp`, `zipkin`, `memory`, and `file` (default: `console`). `memory` is only supported for testing purposes.
  - **`options`** (`object`) — These options are supported:
    - **`url`** (`string`) — The URL to send the telemetry to. Required for `otlp` exporter. This has no effect on `console`, `memory`, and `file` exporters.
    - **`headers`** (`object`) — Optional headers to send with the telemetry. This has no effect on `console`, `memory`, and `file` exporters.
    - **`path`** (`string`) — The path where spans are written when using the `file` exporter.
    - **`protocol`** (`string`) — OTLP transport protocol. Supported values are `http` and `grpc`. Defaults to `http`.
    - **`transport`** (`string`) — Alias for `protocol`. Supported values are `http` and `grpc`. Defaults to `http`.
- **`diagLogger`** (`boolean`) — Enable the OpenTelemetry diagnostic logger. Diagnostic messages are forwarded to the Platformatic global logger using the current logger level.

### `basePath`

The base path for the Platformatic Runtime. Set it when your application is deployed under a subpath, for example, `/api`.
The runtime will automatically strip the base path from the incoming requests.

:::important
OTLP traces can be consumed by different solutions, like [Jaeger](https://www.jaegertracing.io/). See the full list [here](https://opentelemetry.io/ecosystem/vendors/).

For OTLP exporters:
- Use HTTP with URLs like `http://localhost:4318/v1/traces`
- Use gRPC with URLs like `http://localhost:4317` and do not include `/v1/traces`
:::

```ts config title="Example JSON object"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  tracing: {
    applicationName: 'test-application',
    diagLogger: true,
    exporter: {
      type: 'otlp',
      options: {
        url: 'http://localhost:4318/v1/traces'
      }
    }
  }
})
```

### `httpCache`

The `httpCache` configuration is used to enable the HTTP cache for the Platformatic Runtime.
It can be a boolean or an object with the following settings:

- **`store`** (`string`) - The store to use for the cache. Set an npm package name to use a custom store or path to a file to use a custom store from a file. By default, the `memory` store is used.
- **`methods`** (`array`) - The HTTP methods to cache. By default, GET and HEAD methods are cached.
- **`cacheTagsHeader`** (`string`) - The header to use for cache tags.
- **`maxCount`** (`integer`) - The maximum number of entries in the cache.
- **`maxSize`** (`integer`) - The maximum size of the cache in bytes.
- **`maxEntrySize`** (`integer`) - The maximum size of a single entry in the cache in bytes.
- **`origins`** (`array`) - Whitelist of origins to cache. Only requests to these origins will be cached. Supports exact string matches and regex patterns. To use a regex, wrap the pattern in forward slashes (e.g., `"/https:\\/\\/.*\\.example\\.com/"`).
- **`cacheByDefault`** (`integer`) - Default cache duration in milliseconds for responses that don't have explicit expiration headers (like `Cache-Control` or `Expires`). If not set, responses without explicit expiration will not be cached.
- **`type`** (`string`) - The type of cache. Can be `"shared"` (default) or `"private"`. A shared cache may store responses that can be shared between users, while a private cache is dedicated to a single user. Note that `s-maxage` directive only applies to shared caches, while `max-age` applies to both.

### `reuseTcpPorts`

Enable the use of the [`reusePort`](https://nodejs.org/dist/latest/docs/api/net.html#serverlistenoptions-callback) option whenever any TCP server starts listening on a port. The default is `true`. This setting can be overridden at the application level.

`reusePort` is what allows multiple workers of the same application to listen on the same port. It is not available on macOS and Windows: on those platforms, an application with a fixed `server.port` and multiple workers is clamped to a single worker with a warning, unless it sets `server.portAssignment` to `perWorkerIncrement` in its capability configuration, so that each worker listens on its own port (`port`, `port + 1`, and so on).

### `logger`

This configures the Platformatic Runtime `logger`, based on [pino](https://getpino.io).

An object with the following settings:

- **`level`** — The log level. Default: `info`. Valid values are: `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`.
- **`transport`** — Configuration for logging transport, see [pino.transport](https://getpino.io/#/docs/transports) for more information. Can be configured in two ways:
  - As a single transport: An object with properties:
    - **`target`** — A string specifying the transport module.
    - **`options`** — An object containing options for the transport.
  - As multiple targets: An object with properties:
    - **`targets`** — An array of objects, each with:
      - **`target`** — A string specifying the transport module.
      - **`options`** — An object containing options for the transport.
      - **`level`** — The log level for this specific transport.
    - **`options`** — An object containing shared options for all targets.
- **`formatters`** — Configuration for logging formatters. An object with properties:
  - **`path`** (**required**) — A string specifying the path to the formatters; the file exports a function for `bindings` and `level`, see [pino.formatters](https://getpino.io/#/docs/api?id=formatters-object) for more information.
- **`timestamp`** — The timestamp format to use in logs. Valid values are: `epochTime`, `unixTime`, `nullTime`, `isoTime`, see [pino.timestamp](https://getpino.io/#/docs/api?id=pino-stdtimefunctions) for more information.
- **`redact`** — Configuration for redacting sensitive information, see [pino.redact]https://getpino.io/#/docs/redaction) for more information. An object with properties:
  - **`paths`** (**required**) — An array of strings specifying paths to redact.
  - **`censor`** — A string to replace redacted values with. Default: `[redacted]`.
- **`captureStdio`** — If `true`, the logger will capture the `stdout` and `stderr` streams of the main application. Default: `false`.
- **`base`** — The base logger configuration; setting to `null` will remove `pid` and `hostname` from the logs, otherwise it can be an object to add custom properties to the logs.
- **`messageKey`** — The key to use for the log message. Default: `msg`.
- **`timestampKey`** — The non-empty key to use for the emitted timestamp. Default: `time`. The `timestamp` option still controls the format; `nullTime` omits the field regardless of its name.
- **`levelKey`** — The non-empty key to use for the emitted log level. Default: `level`. When a custom level formatter returns a `level` field, it is renamed while preserving its value and all other fields. Formatters that already emit a different key are left unchanged.
- **`pino`** — Configures the keys used to recognize Pino log entries emitted by worker applications before wrapping them in `stdout` or `stderr`. An object with properties:
  - **`level`** — The key that contains the log level. Defaults to `logger.levelKey`, or `level` when not configured.
  - **`time`** — The key that contains the log timestamp. Defaults to `logger.timestampKey`, or `time` when not configured.
  - **`message`** — The key that contains the log message. Defaults to `logger.messageKey`, or `msg` when not configured.
- **`customLevels`** — Configuration for custom levels. Names defined here can also be used as the logger's `level`. See [pino.customLevels](https://getpino.io/#/docs/api?id=customlevels-object) for more information.
- **`openTelemetryExporter`** — Configuration for exporting logs to OpenTelemetry collectors. When configured alongside the `tracing` section, logs are automatically enriched with trace context (trace ID, span ID, trace flags) for correlation with distributed traces. An object with properties:
  - **`protocol`** (**required**) — The protocol to use for export. Valid values are: `http`, `grpc`.
  - **`url`** (**required**) — The OTLP collector endpoint URL.

  When used with tracing configuration, the service name and version from `tracing.applicationName` and `tracing.version` are automatically included as resource attributes when using `getLogger()`. See the [OpenTelemetry Logging Guide](../../guides/opentelemetry-logging.md) for detailed examples.

Worker log recognition inherits the emission keys automatically. Explicit `pino` settings override the corresponding emission keys individually, allowing recognition of logs from third-party loggers with different field names. For example, this configuration emits and recognizes the same custom keys without a `pino` mapping:

```json
{
  "logger": {
    "messageKey": "message",
    "timestampKey": "timestamp",
    "timestamp": "isoTime",
    "levelKey": "severity"
  }
}
```

Apply the same emission keys to application logger configurations when overriding the runtime logger settings.

### `undici`

This configures the [`undici`](https://undici.nodejs.org) global
[Dispatcher](https://undici.nodejs.org/#/docs/api/Dispatcher).
Allowing to configure the options in the agent as well as [interceptors](https://undici.nodejs.org/#/docs/api/Dispatcher?id=dispatchercomposeinterceptors-interceptor).

```ts config title="Example JSON object"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  undici: {
    keepAliveTimeout: 1000,
    keepAliveMaxTimeout: 1000,
    interceptors: [
      {
        module: 'undici-oidc-interceptor',
        options: {
          clientId: process.env.PLT_CLIENT_ID ?? '',
          clientSecret: process.env.PLT_CLIENT_SECRET ?? '',
          idpTokenUrl: process.env.PLT_IDP_TOKEN_URL ?? '',
          origins: [
            process.env.PLT_EXTERNAL_SERVICE ?? ''
          ]
        }
      }
    ]
  }
})
```

Custom interceptors must implement the Undici 8 dispatcher handler lifecycle. Interceptors using the legacy
`onConnect`, `onHeaders`, `onData`, `onComplete`, or `onError` callbacks must be updated before upgrading to Runtime
v4. See [Update custom Undici interceptors](../../guides/migrate-v4.md#update-custom-undici-interceptors).

It's important to note that `IDP` stands for Identity Provider, and its token `url` is the URL that will be called to generate a new token.

### `applicationTimeout`

The number of milliseconds to wait when invoking another application using the its `plt.local` before considering the request timed out. Default: `300000` (5 minutes).

### `loadBalancing`

How the requests sent to another application through its `plt.local` domain are distributed among the workers of that application. It has no effect on applications with a single worker.

- `round-robin` (default): each worker receives the same number of requests, in turn.
- `least-inflight`: each request goes to the worker with the fewest requests still waiting for a response. When the workers are equally busy the requests are distributed in turn, as with `round-robin`.

`least-inflight` helps when the requests have very different costs, for instance when a few pages take much longer to render than the others. A worker which is busy with an expensive request answers later, so it has more requests waiting and receives fewer new ones, rather than having them queue up while other workers are idle. When all the requests cost about the same the two strategies behave alike.

Each thread only counts the requests it sent itself, and a request stops being counted as soon as its response starts. The choice is therefore made independently by each worker of the calling application, for instance by each worker of a gateway.

```json title="Example configuration"
{
  "loadBalancing": "least-inflight"
}
```

### `messagingTimeout`

The number of milliseconds to wait when invoking another application using the messaging API before considering the request timed out. Default: `300000` (5 minutes).

### `startupConcurrency`

The maximum number of concurrent operations during runtime startup, including application setup, starting/stopping workers, and health checks. This controls how many applications can be started in parallel.

Default: `os.availableParallelism() * 2` (typically twice the number of CPU cores). Minimum: `1`.

Setting a lower value can be useful when:

- Applications have heavy initialization that competes for resources
- You want more predictable startup ordering
- Memory is constrained during startup

```ts config title="Example configuration"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  startupConcurrency: 4
})
```

### `metrics`

This configures the Platformatic Runtime Prometheus server. The Prometheus server exposes aggregated metrics from the Platformatic Runtime applications.

The same server also exposes Kubernetes readiness and liveness probes when [`healthProbes`](#healthprobes) is enabled without object overrides. If `metrics.enabled` is `false` and `healthProbes` is enabled without object overrides, the server exposes only the probe endpoints. If both `metrics.enabled` and `healthProbes` are `false`, the server is not started.

When `healthProbes` is an object with a different resolved `hostname` and `port`, the Prometheus server follows only the metrics configuration and health probes are exposed on their own server.

- **`enabled`** (`boolean` or `string`). If `true`, the Prometheus server will be started. Metrics are disabled by default when the `metrics` section is omitted. Set `metrics` to `true` or provide an object to enable them.
- **`hostname`** (`string`). The hostname where the Prometheus server will be listening. Default: `0.0.0.0`.
- **`port`** (`number`). The port where the Prometheus server will be listening. Default: `9090`.
- **`endpoint`** (`string`). The endpoint where the Prometheus server will be listening. Default: `/metrics`.
- **`https`** (`object`). Optional configuration for serving the Prometheus, readiness, and liveness endpoints over HTTPS. It supports the same certificate options as [`server.https`](#server):
  - **`allowHTTP1`** (`boolean`). If `true`, the server will also accept HTTP/1.1 connections when HTTP/2 is enabled. Default: `false`.
  - **`key`** (**required**, `string`, `object`, or `array`). A private key as an inline PEM string, an object with a `path` property pointing to a private key file, or an array of either form.
  - **`cert`** (**required**, `string`, `object`, or `array`). A certificate as an inline PEM string, an object with a `path` property pointing to a certificate file, or an array of either form.
  - **`requestCert`** (`boolean`). Request a client certificate.
  - **`rejectUnauthorized`** (`boolean`). Reject clients without a valid certificate when `requestCert` is enabled.
- **`auth`** (`object`). Optional configuration for the Prometheus server authentication.
  - **`username`** (`string`). The username for the Prometheus server authentication.
  - **`password`** (`string`). The password for the Prometheus server authentication.
- **`readiness`** (`object` or `boolean`, default: `true`). Optional configuration for the Prometheus server readiness checks. If set to `true`, default readiness checks are enabled. If an object is provided, it can include:
  - **`endpoint`** (`string`). The endpoint for the Prometheus server readiness checks. Default: `/ready`.
  - **`success`** (`object`). The success criteria for the Prometheus server readiness checks.
    - **`statusCode`** (`number`). The HTTP status code indicating success. Default: `200`.
    - **`body`** (`string`). The response body indicating success. Default: `OK`.
  - **`fail`** (`object`). The failure criteria for the Prometheus server readiness checks.
    - **`statusCode`** (`number`). The HTTP status code indicating failure. Default: `500`.
    - **`body`** (`string`). The response body indicating failure. Default: `ERR`.
- **`liveness`** (`object` or `boolean`, default: `true`). Optional configuration for the Prometheus server liveness checks. If set to `true`, default liveness checks are enabled. If an object is provided, it can include:
  - **`endpoint`** (`string`). The endpoint for the Prometheus server liveness checks. Default: `/status`.
  - **`success`** (`object`). The success criteria for the Prometheus server liveness checks.
    - **`statusCode`** (`number`). The HTTP status code indicating success. Default: `200`.
    - **`body`** (`string`). The response body indicating success. Default: `OK`.
  - **`fail`** (`object`). The failure criteria for the Prometheus server liveness checks.
    - **`statusCode`** (`number`). The HTTP status code indicating failure. Default: `500`.
    - **`body`** (`string`). The response body indicating failure. Default: `ERR`.
- **`healthChecksTimeouts`**: Deprecated. This setting is accepted for compatibility but is no longer used.
- **`plugins`** (array of `string`): A list of Fastify plugin to add to the Prometheus server.
- **`applicationLabel`** (`string`, default: `'applicationId'`): The label name to use for the application identifier in metrics (e.g., `'applicationId'`, `'serviceId'`, or any custom label name).
- **`httpClientMetrics`** (`boolean` or `string`, default: `false`): Enable outgoing HTTP client request duration metrics (`http_client_request_duration_seconds`). This metric includes labels for the method, status code, dispatcher URL, and error type.
- **`aggregateWorkers`** (`boolean` or `string`, default: `false`): Merge the metrics of all the workers of each application into a single set of series, without the `workerId` label. Counters and histograms are summed and stay monotonic when workers restart. Gauges are merged with the aggregator of the metric, which is a sum unless the metric specifies otherwise (for instance, `nodejs_eventloop_utilization` is averaged). Summaries are still reported per worker because quantiles cannot be merged. See [Aggregating worker metrics](../../guides/metrics.md#aggregating-worker-metrics).
- **`timeout`** (`number`, default: `10000`): The timeout to wait for each worker metrics before skipping it.
- **`httpCustomLabels`** (array of `object`): Custom labels to add to HTTP metrics (`http_request_all_duration_seconds` and `http_request_all_summary_seconds`). Each label extracts its value from an HTTP request header. By default, no custom labels are added. Each object supports:
  - **`name`** (**required**, `string`): The label name to use in metrics.
  - **`header`** (**required**, `string`): The HTTP request header to extract the value from.
  - **`default`** (`string`): Default value when the header is missing. Defaults to `"unknown"`.

```ts config title="Example httpCustomLabels Configuration"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  metrics: {
    enabled: true,
    httpCustomLabels: [
      {
        name: 'callerTelemetryId',
        header: 'x-plt-telemetry-id',
        default: ''
      }
    ]
  }
})
```

- **`otlpExporter`** (`object`): Optional configuration for exporting Prometheus metrics to an OpenTelemetry Protocol (OTLP) endpoint. This enables pushing metrics to OTLP-compatible collectors like OpenTelemetry Collector, Grafana Cloud, or other observability platforms. The object supports the following settings:
  - **`enabled`** (`boolean` or `string`): Enable or disable OTLP metrics export. Default: `true` if endpoint is configured.
  - **`endpoint`** (**required**, `string`): OTLP endpoint URL for metrics (e.g., `http://localhost:4318/v1/metrics`).
  - **`interval`** (`number` or `string`): Interval in milliseconds between metric pushes. Default: `60000` (60 seconds).
  - **`headers`** (`object`): Additional HTTP headers for authentication or custom metadata. Common use cases include API keys or authentication tokens.
  - **`serviceName`** (`string`): Service name for OTLP resource attributes. Defaults to the application ID.
  - **`serviceVersion`** (`string`): Service version for OTLP resource attributes. Optional.

```ts config title="Example OTLP Metrics Configuration"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  metrics: {
    enabled: true,
    port: 9090,
    otlpExporter: {
      endpoint: 'http://otel-collector:4318/v1/metrics',
      interval: 30000,
      headers: {
        'x-api-key': process.env.OTLP_API_KEY ?? ''
      },
      serviceName: 'my-platformatic-app',
      serviceVersion: '1.0.0'
    }
  }
})
```

If the `metrics` object is not provided, the Prometheus server will not be started.

### `managementApi`

> **Warning:** Experimental. The feature is not subject to semantic versioning rules. Non-backward compatible changes or removal may occur in any future release. Use of the feature is not recommended in production environments.

An optional object that configures the Platformatic Management Api. If this object
is not provided, the Platformatic Management Api will be started by default. If enabled,
it will listen to UNIX Socket/Windows named pipe located at `platformatic/pids/<PID>`
inside the OS temporary folder.

- **`logs`** (`object`). Optional configuration for the runtime logs.
  - **`maxSize`** (`number`). Maximum size of the logs that will be stored in the file system in MB. Default: `200`. Minimum: `5`.
- **`socket`** (`string`). Optional custom path for the control socket. If not specified, the default platform-specific location is used (`platformatic/runtimes/<PID>/socket` on Unix, `\\.\pipe\platformatic-<PID>` on Windows).

### `management`

The runtime-level `management` configuration enables the ITC (Inter-Thread Communication) management client for **all** applications in the runtime. This is particularly useful for single-app deployments where you want every worker to have access to management operations without specifying `management` on each individual application.

The value is inherited by all applications that do not explicitly set their own `management` configuration. Individual applications can override or disable the runtime-level setting.

```ts config title="Enable management for all applications"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  management: true,
  applications: [
    {
      id: 'app1',
      path: './services/app1'
    },
    {
      id: 'app2',
      path: './services/app2'
    }
  ]
})
```

```ts config title="Enable management globally, disable for a specific application"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  management: true,
  applications: [
    {
      id: 'orchestrator',
      path: './services/orchestrator'
    },
    {
      id: 'worker',
      path: './services/worker',
      management: false
    }
  ]
})
```

```ts config title="Restrict operations globally"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  management: {
    operations: [
      'getRuntimeStatus',
      'getApplicationsIds'
    ]
  },
  applications: [
    {
      id: 'app1',
      path: './services/app1'
    }
  ]
})
```

The configuration format is the same as the per-application `management` setting (boolean or object with `enabled` and `operations`). See the [per-application management](#management) section for the full list of available operations.

### verticalScaler

Removed. Use predictive [`workers`](#workers) settings; see the [Watt v4 migration guide](../../guides/migrate-v4.md#update-dynamic-worker-scaling).

### policies

The `policies` configuration is used to define security policies that control communication between applications in the runtime. The security model follows an "allow by default" approach, meaning all inter-application communication is permitted unless explicitly restricted.

Configuration options:

- **`deny`** (`object`). An object that defines communication restrictions between applications. The key is the source application ID, and the value is the target application ID that should be blocked (the value can also be an array of IDs). The blocking is bidirectional. For example, denying communication from `application-1` to `application-2` will also automatically block communication from `application-2` to `application-1`.

When policies are configured, `fetch` requests or messaging API calls between blocked application will throw an exception.

### compileCache

The `compileCache` configuration enables Node.js module compile cache to improve application startup performance. When enabled, V8 compiled code is stored on disk and reused on subsequent starts, significantly reducing startup time for applications with many dependencies.

:::note
This feature is available on all supported Node.js versions.
:::

The configuration can be a boolean or an object:

```ts config title="Simple boolean configuration"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  compileCache: true
})
```

```ts config title="Object configuration"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  autoload: {
    path: 'web'
  },
  compileCache: {
    enabled: true,
    directory: '.plt/compile-cache',
    awaitFirstWorker: true
  }
})
```

Configuration options:

- **`enabled`** (`boolean`). Enable or disable the compile cache. Default: `true` when the object form is used.
- **`directory`** (`string`). The directory to store the compile cache. Default: `.plt/compile-cache` relative to the application root.
- **`awaitFirstWorker`** (`boolean`). Wait for the first worker's compile cache to be flushed before starting additional workers. Default: `false`.

Compile cache is enabled by default at runtime level. Set `compileCache` to `false`, or set `enabled` to `false` in the object form, to disable it.

**Performance considerations:**

- **First run**: The initial startup may be slightly slower as the cache is populated.
- **Subsequent runs**: Startup time is significantly reduced as compiled code is loaded from the cache.
- **Disk space**: The cache grows with the size of your codebase and dependencies.

**Limitations:**

- **Code coverage**: V8 coverage precision may be reduced for cached functions. Disable compile cache when running coverage tests.
- **Node.js version changes**: The cache is automatically invalidated when the Node.js version changes.

This configuration can also be set at the application level to override the runtime-level setting:

```ts config title="Application-level override"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [
    {
      id: 'my-app',
      path: './services/my-app',
      compileCache: {
        enabled: false
      }
    }
  ]
})
```

### management

The `management` per-application configuration grants an application access to runtime management operations directly through the ITC (Inter-Thread Communication) channel. This allows orchestrator-style applications to list services, restart applications, inspect configuration, proxy requests, and more — without requiring the HTTP-based `managementApi` to be enabled.

When enabled, a `ManagementClient` instance is available via `getManagement()` inside the application worker. Applications without `management` enabled have no access to these operations.

This setting can also be configured at the [runtime level](#management) to apply to all applications at once.

The configuration can be a boolean or an object:

```ts config title="Grant full management access"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [
    {
      id: 'orchestrator',
      path: './services/orchestrator',
      management: true
    }
  ]
})
```

```ts config title="Restrict to specific operations"
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [
    {
      id: 'dashboard',
      path: './services/dashboard',
      management: {
        operations: [
          'getRuntimeStatus',
          'getApplicationsIds',
          'getApplicationDetails'
        ]
      }
    }
  ]
})
```

Configuration options (object form):

- **`enabled`** (`boolean`). Enable or disable management access. Default: `true` when the object form is used.
- **`operations`** (`array` of `string`s). An optional whitelist of allowed operations. If omitted, all operations are available.

**Available operations:**

| Operation                              | Description                                  |
| -------------------------------------- | -------------------------------------------- |
| `getRuntimeStatus`                     | Get the current runtime status               |
| `getRuntimeMetadata`                   | Get runtime metadata (pid, versions, uptime) |
| `getRuntimeConfig`                     | Get the runtime configuration                |
| `getRuntimeEnv`                        | Get the runtime environment variables        |
| `getApplicationsIds`                   | List all application IDs                     |
| `getApplications`                      | Get details for all applications             |
| `getWorkers`                           | Get worker thread information                |
| `getApplicationDetails(id)`            | Get details for a specific application       |
| `getApplicationConfig(id)`             | Get an application's configuration           |
| `getApplicationEnv(id)`                | Get an application's environment variables   |
| `getApplicationOpenapiSchema(id)`      | Get an application's OpenAPI schema          |
| `getApplicationGraphqlSchema(id)`      | Get an application's GraphQL schema          |
| `getMetrics(format)`                   | Get runtime metrics                          |
| `startApplication(id)`                 | Start an application                         |
| `stopApplication(id)`                  | Stop an application                          |
| `restartApplication(id)`               | Restart an application                       |
| `restart(applications)`                | Restart selected applications                |
| `addApplications(applications, start)` | Dynamically add applications                 |
| `removeApplications(ids)`              | Remove applications                          |
| `inject(id, injectParams)`             | Proxy an HTTP request to another application |

**Usage example inside a privileged application:**

Use [`getManagement()`](/docs/reference/runtime/globals#messaging-and-shared-context) from `@platformatic/globals` to access the management API.

```javascript
import { getManagement } from '@platformatic/globals'

export function create () {
  const app = fastify()
  const management = getManagement()

  app.get('/services', async () => {
    const { applications } = await management.getApplications()
    return applications
  })

  app.post('/services/:id/restart', async req => {
    await management.restartApplication(req.params.id)
    return { ok: true }
  })

  app.get('/proxy/:id/*', async req => {
    const { id, '*': url } = req.params
    return management.inject(id, {
      method: 'GET',
      url: '/' + url
    })
  })

  return app
}
```

## Environment variables

A configuration file is a program, so it reads its environment directly. There are no `{PLT_X}` placeholders and nothing interpolates strings on your behalf:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [{ id: 'api', path: './api' }],
  basePath: process.env.PLT_BASE_PATH ?? '/'
})
```

Because nothing coerces the result afterwards, what you write depends on what the setting holds:

| The setting is | Write |
|----------------|-------|
| a string       | `process.env.NAME ?? 'default'` |
| a number       | `Number(process.env.NAME \|\| 3042)` |
| an enum        | a check that narrows the value to the allowed members |
| a boolean      | the comparison you mean — `process.env.NAME === 'true'` |

`\|\|` rather than `??` for a number, because `NAME=` in an env file supplies the empty string, and the empty string is present.

An enum needs more than a fallback: `process.env.NAME ?? 'info'` has type `string`, and `string` is not one of `level`'s seven members. `wattpm-utils migrate` writes a helper into the file for this, and it is worth keeping:

```ts config env=PLT_SERVER_LOGGER_LEVEL=debug
import { createWattConfig } from 'wattpm'

function requiredEnum <const T extends readonly string[]> (name: string, allowed: T): T[number] {
  const value = process.env[name]

  if (!value || !allowed.includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')}`)
  }

  return value as T[number]
}

export default createWattConfig({
  autoload: { path: 'web' },
  logger: {
    level: requiredEnum('PLT_SERVER_LOGGER_LEVEL',
      ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  }
})
```

### Env files

`.env` files are still loaded, and their values are in `process.env` by the time the configuration file runs:

```plaintext title=".env"
PLT_SERVER_LOGGER_LEVEL=debug
```

Four names are recognized in each directory: `.env`, `.env.local`, `.env.<mode>` and
`.env.<mode>.local` (`mode` is `'development'` under `wattpm dev`, `'production'` under
`wattpm build`/`wattpm start`, or whatever `--mode <name>` set). Within one directory, a
mode-specific file beats the generic one, and a `.local` file beats its committed counterpart:
`.env.<mode>.local` > `.env.<mode>` > `.env.local` > `.env`.

Every directory from the configuration file's own up to the project root is layered, nearest first, so an application's `.env` overrides the root's. Variables already set in the real environment win over every file, which is what makes this work on the command line:

```bash
PLT_SERVER_LOGGER_LEVEL=trace npx wattpm start
```

An `env` block configures the application that runs — it is not visible while configuration is
being evaluated, at any position. A value that a config file itself needs to read must come from
the real environment or an env file, not from an `env` block.

### Variables the runtime no longer sets

`PLT_DEV`, `PLT_ENVIRONMENT` and `PLT_ROOT` are no longer injected. An application reading `process.env.PLT_ROOT` (or either of the other two) gets `undefined`.

There is no drop-in replacement, because `PLT_ROOT` meant two different directories depending on who read it: inside a configuration file it was that file's own directory, while application code received the runtime root. For a module that wants its own directory, use `import.meta.dirname`. For the branch that `PLT_DEV` used to carry, take it from the configuration context, which is typed:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig(context => ({
  autoload: { path: 'web' },
  logger: { level: context.production ? 'warn' : 'debug' }
}))
```

`wattpm-utils migrate` reports every read of these three in your source, with the file and line, because it cannot rewrite them for you.

`NODE_ENV` is the one variable the runtime still defaults, and it does so at the bottom of the layering — anything you set wins.

<Issues />
