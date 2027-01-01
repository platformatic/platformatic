import { importCapabilityAndConfig, validationOptions } from '@platformatic/basic'
import {
  extractModuleFromSchemaUrl,
  findConfigurationFile,
  isEnabled,
  kMetadata,
  loadConfiguration,
  loadConfigurationModule,
  loadModule,
  omitProperties,
  runtimeUnwrappablePropertiesList
} from '@platformatic/foundation'
import { realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { isAbsolute, join, resolve as resolvePath } from 'node:path'

import {
  ApplicationIdCollisionError,
  InspectAndInspectBrkError,
  InspectorHostError,
  InspectorPortError,
  InvalidArgumentError,
  InvalidEntrypointError
} from './errors.js'
import { schema } from './schema.js'
import { upgrade } from './upgrade.js'

// Validate and coerce workers values early to avoid runtime hangs when invalid
function coercePositiveInteger (value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1) return null
    return value
  }
  if (typeof value === 'string') {
    // Trim to handle accidental spaces
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    const num = Number(trimmed)
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) return null
    return num
  }
  return null
}

function raiseInvalidWorkersError (location, received, hint) {
  const extra = hint ? ` (${hint})` : ''
  throw new InvalidArgumentError(`${location} workers must be a positive integer; received "${received}"${extra}`)
}

function parseWorkers (config, prefix, defaultWorkers = { static: 1, dynamic: false }) {
  if (typeof config.workers !== 'undefined') {
    // Number
    if (typeof config.workers !== 'object') {
      const coerced = coercePositiveInteger(config.workers)

      if (coerced === null) {
        const raw = config.workers
        const hint = typeof raw === 'string' && /\{.*\}/.test(raw) ? 'check your environment variable' : ''
        raiseInvalidWorkersError(prefix, config.workers, hint)
      } else {
        config.workers = { static: coerced, dynamic: false }
      }
      // Object
    } else {
      for (const key of ['minimum', 'maximum', 'static', 'initial']) {
        if (typeof config.workers[key] === 'undefined') {
          continue
        }

        const coerced = coercePositiveInteger(config.workers[key])
        if (coerced === null) {
          const raw = config.workers
          const hint = typeof raw === 'string' && /\{.*\}/.test(raw) ? 'check your environment variable' : ''
          raiseInvalidWorkersError(`${prefix} ${key}`, config.workers, hint)
        } else {
          config.workers[key] = coerced
        }
      }
    }
  } else {
    config.workers = {}
  }

  // Fill missing values from defaults
  for (const key of ['minimum', 'maximum', 'static', 'dynamic']) {
    if (typeof config.workers[key] === 'undefined' && typeof defaultWorkers[key] !== 'undefined') {
      config.workers[key] = defaultWorkers[key]
    }
  }

  // With dynamic workers, resolve the limits and the number of workers to start with
  if (config.workers.dynamic) {
    // The maximum defaults to the total and cannot exceed it, the minimum cannot exceed the maximum
    const total = config.workers.total ?? defaultWorkers.total ?? availableParallelism()
    const maximum = Math.min(config.workers.maximum ?? total, total)
    const minimum = Math.min(config.workers.minimum ?? 1, maximum)

    // Applications start with "initial" workers, by default the minimum ("static" is not used)
    const initial = config.workers.initial

    config.workers.maximum = maximum
    config.workers.minimum = minimum
    config.workers.static = Math.max(minimum, Math.min(initial ?? minimum, maximum))

    if (typeof initial !== 'undefined') {
      config.workers.initial = config.workers.static
    }
  }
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

export async function wrapInRuntimeConfig (config, context) {
  let applicationId = 'main'
  try {
    const packageJson = JSON.parse(await readFile(join(config[kMetadata].root, 'package.json'), 'utf-8'))
    applicationId = packageJson?.name ?? 'main'

    if (applicationId.startsWith('@')) {
      applicationId = applicationId.split('/')[1]
    }
  } catch (err) {
    // on purpose, the package.json might be missing
  }

  // Carry over only the server properties that the user actually set, so
  // we do not end up with a `{ hostname: undefined, ... }` object that then
  // gets populated by schema defaults or trips truthy checks downstream.
  const server = {}
  if (config.server) {
    for (const key of ['hostname', 'port', 'http2', 'https']) {
      if (config.server[key] !== undefined) {
        server[key] = config.server[key]
      }
    }
  }
  const production = context?.isProduction ?? context?.production

  const runtimeConfig = config.runtime ?? {}

  // Important: do not change the order of the properties in this object
  /* c8 ignore next */
  const wrapped = {
    $schema: schema.$id,
    ...(Object.keys(server).length > 0 ? { server } : {}),
    watch: !production,
    ...omitProperties(runtimeConfig, runtimeUnwrappablePropertiesList),
    entrypoint: applicationId,
    applications: [
      {
        id: applicationId,
        path: config[kMetadata].root,
        config: config[kMetadata].path,
        ...(runtimeConfig.application ?? {})
      }
    ]
  }

  return loadConfiguration(wrapped, context?.schema ?? schema, {
    validationOptions,
    transform,
    upgrade,
    replaceEnv: true,
    root: config[kMetadata].root,
    ...context
  })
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

export async function prepareApplication (config, application, defaultWorkers) {
  // We need to have absolute paths here, ot the `loadConfig` will fail
  // Make sure we don't resolve if env var was not replaced
  if (application.path && !isAbsolute(application.path) && !application.path.match(/^\{.*\}$/)) {
    application.path = resolvePath(config[kMetadata].root, application.path)
  }

  if (application.path && application.config) {
    application.config = resolvePath(application.path, application.config)
  }

  // Skip capability detection for external services (url without path)
  // These services will have their path resolved later in runtime.js #setupApplication
  // Attempting to detect capability here would cause slow glob operations on the cwd
  if (application.url && !application.path) {
    application.type = 'unknown'
  } else {
    try {
      let pkg

      if (application.config) {
        const applicationConfig = await loadConfiguration(
          application.config,
          undefined,
          config[kMetadata].envFile ? { envFile: false } : undefined
        )
        pkg = await loadConfigurationModule(application.path, applicationConfig)

        application.type = extractModuleFromSchemaUrl(applicationConfig, true).module
        application.skipTelemetryHooks = pkg.skipTelemetryHooks
      } else {
        // Applications without the config property may still have a configuration file in their folder.
        // As the workers do, discover it and derive the capability from its $schema, so that a
        // placeholder in the schema resolves with the env file of the runtime and a .env file found
        // above the application is not picked up unless the runtime asked for it.
        const configFile = await findConfigurationFile(application.path)
        const applicationConfig = configFile
          ? await loadConfiguration(
            join(application.path, configFile),
            undefined,
            config[kMetadata].envFile ? { envFile: false } : undefined
          )
          : null

        const module = applicationConfig ? extractModuleFromSchemaUrl(applicationConfig) : null

        if (module) {
          pkg = await loadConfigurationModule(application.path, applicationConfig)
          application.type = module.module
        } else {
          const { moduleName, capability } = await importCapabilityAndConfig(application.path)
          pkg = capability

          application.type = moduleName
        }
      }

      application.skipTelemetryHooks = pkg.skipTelemetryHooks

      // This is needed to work around Rust bug on dylibs:
      // https://github.com/rust-lang/rust/issues/91979
      // https://github.com/rollup/rollup/issues/5761
      const _require = createRequire(application.path)
      for (const m of pkg.modulesToLoad ?? []) {
        const toLoad = _require.resolve(m)
        loadModule(_require, toLoad).catch(() => {})
      }
    } catch (err) {
      // This should not happen, it happens on running some unit tests if we prepare the runtime
      // when not all the applications configs are available. Given that we are running this only
      // to ddetermine the type of the application, it's safe to ignore this error and default to unknown
      application.type = 'unknown'
    }
  }

  // Validate and coerce per-service workers
  parseWorkers(application, `Service "${application.id}"`, defaultWorkers)

  application.entrypoint = application.id === config.entrypoint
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

function canonicalPath (path) {
  try {
    return realpathSync(path)
  } catch {
    return resolvePath(path)
  }
}

// An autoloaded directory and an explicitly configured entry with the same id are the same application
// only when they point to the same place: either the configured path resolves to the autoloaded
// directory, or the entry is external and the autoloaded directory is where "resolve" would put it.
// When they don't, returns a description of the configured entry to report in the error.
function conflictingApplicationSource (root, resolvedApplicationsPath, existing, entryPath) {
  if (existing.path) {
    // The path still contains a placeholder, which means the environment variable was not replaced.
    // There is nothing to compare in that case.
    if (existing.path.match(/^\{.*\}$/)) {
      return null
    }

    const existingPath = isAbsolute(existing.path) ? existing.path : resolvePath(root, existing.path)

    return canonicalPath(existingPath) === canonicalPath(entryPath) ? null : `the path "${existing.path}"`
  }

  if (existing.url) {
    const resolvedPath = join(resolvedApplicationsPath, existing.id)

    return canonicalPath(resolvedPath) === canonicalPath(entryPath) ? null : `the URL "${existing.url}"`
  }

  return null
}

export async function transform (config, _, context) {
  const production = context?.isProduction ?? context?.production
  const environment = production ? 'production' : 'development'
  const applications = [...(config.applications ?? []), ...(config.services ?? []), ...(config.web ?? [])]

  const watchType = typeof config.watch
  if (watchType === 'string') {
    config.watch = config.watch === 'true'
  } else if (watchType === 'undefined') {
    config.watch = !production
  }

  // Migrate the old verticalScaler property, only applied if the new settings are not set, otherwise workers takes precedence
  // TODO: Remove in the next major version
  if (config.verticalScaler) {
    config.workers ??= {}
    config.workers.total ??= config.verticalScaler.maxTotalWorkers
    config.workers.dynamic ??= config.verticalScaler.enabled
    config.workers.minimum ??= config.verticalScaler.minWorkers ?? 1
    config.workers.maximum ??= config.verticalScaler.maxWorkers ?? config.verticalScaler.maxTotalWorkers ?? 1
    config.workers.maxMemory ??= config.verticalScaler.maxTotalMemory

    if (config.verticalScaler.cooldownSec) {
      config.workers.cooldown ??= config.verticalScaler.cooldownSec * 1000
    }
    if (config.verticalScaler.gracePeriod) {
      config.workers.gracePeriod ??= config.verticalScaler.gracePeriod
    }
    if (config.verticalScaler.scaleUpELU) {
      config.workers.scaleUpELU ??= config.verticalScaler.scaleUpELU
    }
    if (config.verticalScaler.scaleDownELU) {
      config.workers.scaleDownELU ??= config.verticalScaler.scaleDownELU
    }

    if (config.verticalScaler.applications) {
      for (const appId in config.verticalScaler.applications) {
        let appConfig = applications.find((app) => app.id === appId)
        if (!appConfig) {
          appConfig = { id: appId, workers: {} }
          applications.push(appConfig)
        }

        const scaleConfig = config.verticalScaler.applications[appId]
        const workersConfig = appConfig.workers

        workersConfig.minimum ??= scaleConfig.minWorkers ?? config.workers.minimum
        workersConfig.maximum ??= scaleConfig.maxWorkers ?? config.workers.maximum

        if (scaleConfig.scaleUpELU) {
          workersConfig.scaleUpELU ??= scaleConfig.scaleUpELU
        }
        if (scaleConfig.scaleDownELU) {
          workersConfig.scaleDownELU ??= scaleConfig.scaleDownELU
        }
      }
    }

    config.verticalScaler = undefined
  }

  if (config.autoload) {
    const { exclude = [], mappings = {} } = config.autoload
    let { path } = config.autoload

    // Capture these before the loop, as config is shadowed in its body
    const root = config[kMetadata].root
    const resolvedApplicationsPath = resolvePath(root, config.resolvedApplicationsBasePath ?? 'external')

    path = resolvePath(root, path)
    const entries = await readdir(path, { withFileTypes: true })

    for (let i = 0; i < entries.length; ++i) {
      const entry = entries[i]

      if (exclude.includes(entry.name) || !entry.isDirectory()) {
        continue
      }

      const mapping = mappings[entry.name] ?? {}
      const id = mapping.id ?? entry.name
      const entryPath = join(path, entry.name)

      let config
      const configFilename = mapping.config ?? (await findConfigurationFile(entryPath))

      if (typeof configFilename === 'string') {
        config = join(entryPath, configFilename)
      }

      const application = { id, config, path: entryPath, ...mapping }
      const existingApplicationId = applications.findIndex(application => application.id === id)

      if (existingApplicationId !== -1) {
        const existing = applications[existingApplicationId]

        // Merging on the id alone can boot local code where the configuration named a repository, as
        // the autoloaded path survives next to the configured url. Reject the duplicate instead: an id
        // is the mesh hostname, the injected PLT_<ID>_URL name, the metrics label and the argument of
        // "wattpm inject", so two different applications cannot share one.
        if (isEnabled(existing.enabled, environment)) {
          const source = conflictingApplicationSource(root, resolvedApplicationsPath, existing, entryPath)

          if (source) {
            throw new ApplicationIdCollisionError(id, entryPath, source)
          }
        }

        applications[existingApplicationId] = { ...application, ...existing }
      } else {
        applications.push(application)
      }
    }
  }

  // The applications this environment disables, by id, are kept so that an application of the
  // runtime can tell one that does not run here from one that does not exist: the gateway leaves
  // out the first and still refuses the second.
  config.disabledApplications = []

  for (let i = applications.length - 1; i >= 0; --i) {
    if (!isEnabled(applications[i].enabled, environment)) {
      config.disabledApplications.unshift(applications[i].id)
      applications.splice(i, 1)
    }
  }

  config.inspectorOptions = undefined
  parseInspectorOptions(config, context?.inspect, context?.inspectBreak)

  let hasValidEntrypoint = false

  // Root-level workers
  parseWorkers(config, 'Runtime', { static: 1, dynamic: false })
  const defaultWorkers = config.workers

  for (let i = 0; i < applications.length; ++i) {
    const application = await prepareApplication(config, applications[i], defaultWorkers)

    if (context?.envFileRoot && application.envfile) {
      application.envfile = resolvePath(context.envFileRoot, application.envfile)
    }

    if (application.entrypoint) {
      hasValidEntrypoint = true
    }
  }

  // If there is no entrypoint, autodetect one
  if (!config.entrypoint) {
    // If there is only one application, it becomes the entrypoint
    if (applications.length === 1) {
      applications[0].entrypoint = true
      config.entrypoint = applications[0].id
      hasValidEntrypoint = true
    } else {
      // Search if exactly application uses @platformatic/gateway
      const gateways = []

      for (const application of applications) {
        if (!application.config) {
          continue
        }

        if (application.type === '@platformatic/gateway') {
          gateways.push(application.id)
        }
      }

      if (gateways.length === 1) {
        applications.find(s => s.id === gateways[0]).entrypoint = true
        config.entrypoint = gateways[0]
        hasValidEntrypoint = true
      }
    }
  }

  if (!hasValidEntrypoint && config.entrypoint && !context.allowMissingEntrypoint) {
    throw new InvalidEntrypointError(config.entrypoint)
  }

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
