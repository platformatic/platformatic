import { createDirectory, kMetadata, loadModule } from '@platformatic/foundation'
import { loadAdditionalApplications } from '@platformatic/foundation/loader'
import { createRequire, findPackageJSON } from 'node:module'
import { availableParallelism } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ApplicationsPortsOverlapError,
  InspectAndInspectBrkError,
  InspectorHostError,
  InspectorPortError,
  InvalidArgumentError,
  MissingDependencyError
} from './errors.js'

// The runtime package's own entry point, which is where the bundled capability copies live.
const runtimeScopePath = fileURLToPath(new URL('../index.js', import.meta.url))

// Validate and coerce workers values early to avoid runtime hangs when invalid
function coercePositiveInteger (value, location) {
  const count = typeof value === 'string' ? Number(value) : value
  if (!Number.isInteger(count) || count < 1) {
    const hint = typeof value === 'string' && /\{.*\}/.test(value) ? ' (check your environment variable)' : ''
    throw new InvalidArgumentError(`${location} workers must be a positive integer; received "${value}"${hint}`)
  }
  return count
}

function coerceWorkers (workers, prefix) {
  if (workers === undefined) return {}

  if (typeof workers !== 'object') {
    return {
      static: coercePositiveInteger(workers, prefix),
      dynamic: false
    }
  }

  for (const key of ['minimum', 'maximum', 'static']) {
    if (workers[key] !== undefined) {
      workers[key] = coercePositiveInteger(workers[key], `${prefix} ${key}`)
    }
  }
  return workers
}

function parseRuntimeWorkers (config) {
  const workers = coerceWorkers(config.workers, 'Runtime')
  workers.total ??= availableParallelism()
  workers.static ??= 1
  workers.dynamic ??= false

  // Ajv does not apply property defaults inside the workers schema's anyOf branches.
  workers.eluThreshold ??= 0.8
  workers.processIntervalMs ??= 10000
  workers.maxScaleUpStep ??= 1
  workers.redistributionMs ??= 10000
  workers.alphaUp ??= 0.2
  workers.alphaDown ??= 0.1
  workers.betaUp ??= 0.1
  workers.betaDown ??= 0.1
  workers.cooldowns ??= {}
  workers.cooldowns.scaleUpAfterScaleUpMs ??= 5000
  workers.cooldowns.scaleUpAfterScaleDownMs ??= 5000
  workers.cooldowns.scaleDownAfterScaleUpMs ??= 30000
  workers.cooldowns.scaleDownAfterScaleDownMs ??= 20000

  if (workers.maximum < workers.minimum) {
    throw new InvalidArgumentError(`Workers minimum (${workers.minimum}) must not exceed maximum (${workers.maximum})`)
  }
  if (workers.dynamic) {
    workers.static = workers.minimum ?? 1
  }

  config.workers = workers
}

function parseApplicationWorkers (applicationConfig, config) {
  const workers = coerceWorkers(applicationConfig.workers, `Service "${applicationConfig.id}"`)
  for (const key of ['minimum', 'maximum', 'static', 'dynamic']) {
    if (workers[key] === undefined && config.workers[key] !== undefined) {
      workers[key] = config.workers[key]
    }
  }

  if (workers.maximum < workers.minimum) {
    throw new InvalidArgumentError(`Workers minimum (${workers.minimum}) must not exceed maximum (${workers.maximum})`)
  }
  if (workers.dynamic) {
    for (const key of ['eluThreshold', 'heapThresholdMb']) {
      if (workers[key] === undefined && config.workers[key] !== undefined) {
        workers[key] = config.workers[key]
      }
    }
    workers.minimum ??= 1
    // An implicit maximum must accommodate the application's required minimum.
    workers.maximum ??= Math.max(workers.minimum, config.workers.total)
    workers.static = workers.minimum
  }

  applicationConfig.workers = workers
}

export function pprofCapturePreloadPath () {
  const require = createRequire(import.meta.url)

  let pprofCapturePath
  try {
    pprofCapturePath = require.resolve('@platformatic/wattpm-pprof-capture')
  } catch (err) {
    // No-op
  }

  return pprofCapturePath
}

export function autoDetectPprofCapture (config) {
  const pprofCapturePath = pprofCapturePreloadPath()

  // Add to preload if not already present
  if (!config.preload) {
    config.preload = []
  } else if (typeof config.preload === 'string') {
    config.preload = [config.preload]
  }

  if (pprofCapturePath && !config.preload.includes(pprofCapturePath)) {
    config.preload.push(pprofCapturePath)
  }

  return config
}

export function parseInspectorOptions (config, inspect, inspectBreak) {
  const hasInspect = inspect != null
  const hasInspectBrk = inspectBreak != null

  if (hasInspect && hasInspectBrk) {
    throw new InspectAndInspectBrkError()
  }

  const value = inspectBreak ?? inspect

  if (!value) {
    return
  }

  let host = '127.0.0.1'
  let port = 9229

  if (typeof value === 'string' && value.length > 0) {
    const splitAt = value.lastIndexOf(':')

    if (splitAt === -1) {
      port = value
    } else {
      host = value.substring(0, splitAt)
      port = value.substring(splitAt + 1)
    }

    port = Number.parseInt(port, 10)

    if (!(port === 0 || (port >= 1024 && port <= 65535))) {
      throw new InspectorPortError()
    }

    if (!host) {
      throw new InspectorHostError()
    }
  }

  config.inspectorOptions = { host, port, breakFirstLine: hasInspectBrk, watchDisabled: !!config.watch }
  config.watch = false
}

/*
  The one entry point for applications added while the runtime is running, shared by the HTTP route
  and the management ITC handler so the two cannot drift.

  An added application is evaluated exactly as boot evaluates one -- its configuration
  file is found in its own directory, its environment is resolved main-side, and it arrives with
  resolvedConfig. Skipping that leaves the worker to look for a config file name that is never written,
  which fails as an unhelpful "unable to initialize the worker".
*/
export async function prepareAddedApplications (config, entries, existingIds = []) {
  const metadata = config[kMetadata]

  const { applications } = await loadAdditionalApplications({
    configPath: metadata.path,
    entries,
    existingIds,
    rootEnvBlock: config.env,
    versionReference: metadata.loader.versionReference,
    versionMismatch: config.versionMismatch,
    onWarning: metadata.loader.onWarning,
    command: metadata.loader.command,
    mode: metadata.loader.mode,
    production: metadata.loader.production,
    realEnv: metadata.loader.realEnv,
    customEnvFile: metadata.loader.customEnvFile,
    // The runtime is the fallback scope for capability resolution, the same as at boot.
    runtimeScope: runtimeScopePath
  })

  const prepared = []

  for (const application of applications) {
    prepared.push(await prepareRuntimeApplication(config, application))
  }

  return prepared
}

const hostnameWildcards = new Set(['0.0.0.0', '::', '[::]'])

// The listener an application declares in its own configuration, when it can be determined without
// starting it. A port coming from an environment variable which was not replaced, an ephemeral port
// and a missing server block all yield null, in which case only the start time check applies.
function declaredListener (applicationConfig) {
  const server = applicationConfig?.server

  if (!server) {
    return null
  }

  const port = Number(server.port)

  if (!Number.isInteger(port) || port <= 0) {
    return null
  }

  return { port, hostname: server.hostname, perWorker: server.portAssignment === 'perWorkerIncrement' }
}

// Two declared listeners can only be compared when both hostnames are known. When a hostname is
// omitted the capability picks its own default, so unless the other side is a wildcard - which
// overlaps with anything - the comparison is left to the start time check.
function declaredListenersOverlap (first, second) {
  const hostname = first.hostname?.toLowerCase()
  const otherHostname = second.hostname?.toLowerCase()

  // A wildcard overlaps with any other hostname, known or not
  if (hostnameWildcards.has(hostname) || hostnameWildcards.has(otherHostname)) {
    return true
  }

  // Both applications rely on the same capability default, so they do collide
  if (typeof hostname === 'undefined' && typeof otherHostname === 'undefined') {
    return true
  }

  // Only one of the two defaults is unknown, so nothing can be concluded here
  if (typeof hostname === 'undefined' || typeof otherHostname === 'undefined') {
    return false
  }

  return hostname === otherHostname
}

function describeDeclaredPorts (listener) {
  const { port, last } = listener
  return port === last ? `port ${port}` : `ports ${port}-${last}, one per worker`
}

// Rejects applications whose declared ports overlap before any of them is started, so that the
// failure does not depend on which worker happens to report its URL first. This is best effort:
// applications whose port cannot be determined here are checked when their workers start.
function verifyApplicationsPorts (applications) {
  const listeners = []

  for (const application of applications) {
    // The validated capability configuration is kept on the application (resolvedConfig), so the
    // declared listener is read from it directly rather than being stashed on a symbol during a
    // separate config-loading pass, as it once was.
    const listener = declaredListener(application.resolvedConfig)

    // Dynamic scaling changes how many ports the application ends up using, so leave it to the start time check
    if (!listener || application.workers?.dynamic) {
      continue
    }

    const workers = listener.perWorker ? (application.workers?.static ?? 1) : 1
    listeners.push({ ...listener, id: application.id, last: listener.port + workers - 1 })
  }

  for (let i = 0; i < listeners.length; i++) {
    for (let j = i + 1; j < listeners.length; j++) {
      const first = listeners[i]
      const second = listeners[j]

      const port = Math.max(first.port, second.port)

      if (port > Math.min(first.last, second.last) || !declaredListenersOverlap(first, second)) {
        continue
      }

      throw new ApplicationsPortsOverlapError(
        first.id,
        describeDeclaredPorts(first),
        second.id,
        describeDeclaredPorts(second),
        port
      )
    }
  }
}

// Everything an application needs regardless of how its capability was determined, taken from the
// loader's envelope before any worker exists rather than by loading the application's config file.
export function finalizeApplication (config, application) {
  // Validate and coerce per-service workers
  parseApplicationWorkers(application, config)

  application.dependencies ??= []
  application.localUrl = `http://${application.id}.plt.local`

  if (typeof application.watch === 'undefined') {
    application.watch = config.watch
  }

  if (typeof application.management === 'undefined' && config.management) {
    application.management = config.management
  }

  return application
}

/*
  The preparation step. The loader resolved the path, selected the capability and imported its schema
  subpath — which carries skipTracingHooks and modulesToLoad — all main-side, before any worker
  existed. So there is nothing to discover here, and in particular no application config file to
  re-read: that is the whole point of evaluating configuration exactly once per load.
*/
export async function prepareRuntimeApplication (config, application) {
  // resolvedConfig replaces the config file path in workerData: the worker receives the validated
  // capability payload as data and never re-reads a file.
  application.resolvedConfig = application.config ?? {}
  application.config = undefined

  /*
    A module application names an npm package as its capability instead of describing one in a file.
    The package is resolved from the runtime root, and its own directory (sourcePath) is kept
    separate from the application's writable root (path) — which the module treats as a working
    directory and which need not exist yet. Keyed on moduleApplication, not module: a regular
    application also carries a module (its detected capability), and must not be resolved this way.
  */
  if (application.moduleApplication) {
    if (!application.path) {
      throw new InvalidArgumentError(`Application "${application.id}" must define path when module is set`)
    }

    try {
      application.sourcePath = dirname(
        findPackageJSON(application.module, resolvePath(config[kMetadata].root, 'noop.js'))
      )
    } catch (error) {
      throw new MissingDependencyError(application.module, { cause: error })
    }

    application.moduleRoot = config[kMetadata].root
    await createDirectory(application.path)
  }

  application.type = application.module ?? 'unknown'
  application.skipTracingHooks = application.capabilityMetadata?.skipTracingHooks ?? false

  // This is needed to work around a Rust bug on dylibs.
  const modulesToLoad = application.capabilityMetadata?.modulesToLoad ?? []

  if (modulesToLoad.length > 0 && application.path) {
    const _require = createRequire(application.sourcePath ?? application.path)

    for (const m of modulesToLoad) {
      try {
        loadModule(_require, _require.resolve(m)).catch(() => {})
      } catch {
        // A module the capability names but the application cannot resolve is not fatal here; the
        // worker reports it with its own context when it actually needs it.
      }
    }
  }

  return finalizeApplication(config, application)
}

function normalizeCaches (caches) {
  // Add the implicit cache before dropping disabled entries so default: false can leave an empty map.
  const normalized = { default: true, ...caches }
  for (const name in normalized) {
    if (normalized[name] === false) {
      delete normalized[name]
    } else if (normalized[name] === true) {
      normalized[name] = {}
    }
  }

  return normalized
}

// The half of the transform the loader does not own: inspector options, worker counts, the
// per-application preparation, and the runtime-level normalizations. This is reached directly,
// having already expanded autoload and resolved enabled in the eval worker.
export async function finalizeConfiguration (config, applications, context, production, prepare) {
  config.inspectorOptions = undefined
  parseInspectorOptions(config, context?.inspect, context?.inspectBreak)

  // Root-level workers
  parseRuntimeWorkers(config)

  if (config.caches === false) {
    delete config.caches
  } else if (config.caches) {
    config.caches = normalizeCaches(config.caches)
  }

  for (let i = 0; i < applications.length; ++i) {
    await prepare(config, applications[i])
  }

  verifyApplicationsPorts(applications)

  if (typeof config.metrics === 'boolean') {
    config.metrics = {
      enabled: config.metrics,
      timeout: 1000
    }
  }

  if (config.policies?.deny) {
    for (const [from, to] of Object.entries(config.policies.deny)) {
      if (typeof to === 'string') {
        config.policies.deny[from] = [to]
      }
    }
  }

  config.applications = applications
  config.web = undefined
  config.services = undefined
  config.logger ??= {}

  if (production) {
    // Any value below 10 is considered as "immediate restart" and won't be processed via setTimeout or similar
    // Important: do not use 2 otherwise ajv will convert to boolean `true`
    config.restartOnError = 2
  } else {
    if (config.restartOnError === true) {
      config.restartOnError = 5000
    } else if (config.restartOnError < 0) {
      config.restartOnError = 0
    }
  }

  // Auto-detect and add pprof capture if available
  autoDetectPprofCapture(config)

  return config
}

/*
  The transform. What is absent is the point:

  - no alias merging, because `services` and `web` do not exist;
  - no autoload expansion and no `enabled` filtering, because both ran in the root eval worker,
    which is the only place either runs. Leaving them reachable here would let a second expansion
    re-merge entries and read the filesystem after the authoritative snapshot already exists;
  - no verticalScaler migration, which the schema audit removes.

  The `autoload` declaration survives as data beside the expanded list — `GET /metadata` reports it
  and `applications:add --save` needs it to decide whether a new application belongs in a mapping
  or as an explicit entry. It is carried, never re-executed.
*/
export async function transformConfiguration (config, _, context) {
  const production = context?.isProduction ?? context?.production
  const applications = config.applications ?? []

  if (typeof config.watch === 'undefined') {
    config.watch = !production
  }

  return finalizeConfiguration(config, applications, context, production, prepareRuntimeApplication)
}
