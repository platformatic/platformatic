import {
  buildPinoFormatters,
  buildPinoTimestamp,
  setPinoLogKeys,
  disablePinoDirectWrite,
  ensureLoggableError,
  getPrivateSymbol,
  parseMemorySize,
  scheduleCompileCacheFlush
} from '@platformatic/foundation'
import { getITC, getLogger, setUndiciThreadInterceptor, updateGlobals } from '@platformatic/globals'
import { addPinoInstrumentation } from '@platformatic/tracing'
import { Buffer } from 'node:buffer'
import { subscribe } from 'node:diagnostics_channel'
import { EventEmitter } from 'node:events'
import { ServerResponse } from 'node:http'
import inspector from 'node:inspector'
import { constants as moduleConstants, enableCompileCache } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { setDefaultHighWaterMark } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { threadId, workerData } from 'node:worker_threads'
import pino from 'pino'
import { install as installUndiciGlobals } from 'undici'
import { exitCodes } from '../errors.js'
import { createApplicationsHealth } from '../shared-health.js'
import { Controller } from './controller.js'
import { initHealthSignalsApi, startEventLoopDelayMonitor } from './health-signals.js'
import { setDispatcher } from './interceptors.js'
import { setupITC } from './itc.js'
import { SharedContext } from './shared-context.js'
import { kStderrMarker } from './symbols.js'

function handlePreInitializationUnhandled (type, timeout, err) {
  const label = `worker ${workerData.worker.index} of the application "${workerData.applicationConfig.id}"`
  const logger = getLogger()
  logger.error({ err: ensureLoggableError(err) }, `The ${label} threw an ${type} before initialization.`)

  setTimeout(() => process.exit(exitCodes.PROCESS_UNHANDLED_ERROR), timeout)
}

class ForwardingEventEmitter extends EventEmitter {
  emitAndNotify (event, ...args) {
    const itc = getITC()
    itc.notify('event', { event, payload: args })
    return this.emit(event, ...args)
  }
}

function patchLogging () {
  disablePinoDirectWrite()

  const kFormatForStderr = getPrivateSymbol(console, 'kFormatForStderr')

  // To avoid out of order printing on the main thread, instruct console to only print to the stdout.
  console._stderr = console._stdout
  console._stderrErrorHandler = console._stdoutErrorHandler

  // To recognize stderr in the main thread, each line is prepended with a special private Unicode character.
  const originalFormatter = console[kFormatForStderr]
  console[kFormatForStderr] = function (args) {
    let string = kStderrMarker + originalFormatter(args).replaceAll('\n', '\n' + kStderrMarker)

    if (string.endsWith(kStderrMarker)) {
      string = string.slice(0, -1)
    }

    return string
  }
}

function setupHandlers (timeout) {
  const unhandledExceptionHandler = handlePreInitializationUnhandled.bind(null, 'uncaught exception', timeout)
  const unhandledRejectionHandler = handlePreInitializationUnhandled.bind(null, 'uncaught rejection', timeout)
  process.on('uncaughtException', unhandledExceptionHandler)
  process.on('unhandledRejection', unhandledRejectionHandler)

  return () => {
    process.removeListener('uncaughtException', unhandledExceptionHandler)
    process.removeListener('unhandledRejection', unhandledRejectionHandler)
  }
}

function createLogger () {
  // Do not propagate runtime transports to the worker
  if (workerData.config.logger) {
    delete workerData.config.logger.transport
  }

  const pinoOptions = {
    level: 'trace',
    name: workerData.applicationConfig.id,
    base: { pid: process.pid, hostname: hostname(), worker: workerData.worker.index },
    ...workerData.config.logger
  }

  if (pinoOptions.formatters) {
    pinoOptions.formatters = buildPinoFormatters(pinoOptions.formatters)
  }
  if (pinoOptions.timestamp || pinoOptions.timestampKey !== undefined) {
    pinoOptions.timestamp = buildPinoTimestamp(pinoOptions.timestamp, pinoOptions.timestampKey)
  }
  setPinoLogKeys(pinoOptions)

  if (workerData.config.logger?.openTelemetryExporter && workerData.applicationConfig.tracing?.enabled !== false) {
    addPinoInstrumentation(pinoOptions)
  }

  return pino(pinoOptions)
}

async function performPreloading (...sources) {
  for (const source of sources) {
    const preload = typeof source.preload === 'string' ? [source.preload] : source.preload

    if (Array.isArray(preload)) {
      for (const file of preload) {
        await import(pathToFileURL(file))
      }
    }
  }
}

function resolveHealthSize (runtimeConfig, applicationConfig, field, logger) {
  const raw = applicationConfig.health?.[field] ?? runtimeConfig.health?.[field]
  if (raw === undefined) {
    return undefined
  }

  const size = typeof raw === 'string' ? parseMemorySize(raw) : raw

  if (!Number.isInteger(size) || size < 0) {
    logger.warn({ [field]: raw }, `Invalid health.${field}, ignoring`)
    return undefined
  }

  return size
}

function setupBufferPool (runtimeConfig, applicationConfig, logger) {
  const size = resolveHealthSize(runtimeConfig, applicationConfig, 'bufferPoolSize', logger)
  if (size !== undefined) {
    Buffer.poolSize = size
  }
}

function setupDefaultHighWaterMark (runtimeConfig, applicationConfig, logger) {
  const size = resolveHealthSize(runtimeConfig, applicationConfig, 'defaultHighWaterMark', logger)
  if (size !== undefined) {
    setDefaultHighWaterMark(false, size)
  }
}

let compileCacheEnabled = false
let compileCacheRequested = false

async function setupCompileCache (runtimeConfig, applicationConfig, logger) {
  // Normalize boolean shorthand: true -> { enabled: true }
  const normalizeConfig = cfg => {
    if (cfg === true) return { enabled: true }
    if (cfg === false) return { enabled: false }
    return cfg
  }

  // Merge runtime and app-level config (app overrides runtime)
  const runtimeCache = normalizeConfig(runtimeConfig.compileCache)
  const appCache = normalizeConfig(applicationConfig.compileCache)
  const config = { ...runtimeCache, ...appCache }

  if (!config.enabled) {
    return
  }

  compileCacheRequested = true
  // Determine cache directory - use applicationConfig.path for the app root
  const cacheDir = config.directory ?? join(applicationConfig.path, '.plt', 'compile-cache')

  try {
    const result = enableCompileCache(cacheDir)
    const { compileCacheStatus } = moduleConstants

    if (result.status === compileCacheStatus.ENABLED) {
      compileCacheEnabled = true
      logger.debug({ directory: result.directory }, 'Module compile cache enabled')
    } else if (result.status === compileCacheStatus.ALREADY_ENABLED) {
      compileCacheEnabled = true
      logger.debug({ directory: result.directory }, 'Module compile cache already enabled')
    } else if (result.status === compileCacheStatus.FAILED) {
      logger.warn({ message: result.message }, 'Failed to enable module compile cache')
    } else if (result.status === compileCacheStatus.DISABLED) {
      logger.debug('Module compile cache disabled via NODE_DISABLE_COMPILE_CACHE')
    }
  } catch (err) {
    logger.warn({ err }, 'Error enabling module compile cache')
  }
}

async function main () {
  let cleanup = null
  let exitOnUnhandledErrors = workerData.config.exitOnUnhandledErrors

  if (exitOnUnhandledErrors === true || typeof exitOnUnhandledErrors === 'undefined') {
    exitOnUnhandledErrors = 100
  }

  if (typeof exitOnUnhandledErrors === 'number' && exitOnUnhandledErrors > 0) {
    cleanup = setupHandlers(exitOnUnhandledErrors)
  }

  installUndiciGlobals(globalThis)
  updateGlobals({
    runtimeId: threadId,
    interceptors: {},
    logger: createLogger(),
    events: new ForwardingEventEmitter()
  })

  const runtimeConfig = workerData.config
  const applicationConfig = workerData.applicationConfig

  setupBufferPool(runtimeConfig, applicationConfig, getLogger())
  setupDefaultHighWaterMark(runtimeConfig, applicationConfig, getLogger())

  // Enable compile cache early before loading user modules
  await setupCompileCache(runtimeConfig, applicationConfig, getLogger())

  await performPreloading(runtimeConfig, applicationConfig)

  /*
    Nothing is layered onto process.env here, and that absence is load-bearing. The loader resolved
    this worker's entire environment main-side -- env-file chains, both env blocks, the injected
    topology URLs, with the real environment authoritative over all of them -- and the worker was
    *spawned* with that result. Re-reading a .env or re-applying an env block on top re-decides
    what was already decided, with the opposite precedence: env blocks were once treated as pins over
    the real environment, and that inversion is now a breaking change -- the real environment is
    authoritative. The suppression of a block value by the real environment is reported at boot,
    main-side, where the ladder is resolved.
  */
  getLogger().debug('Using the worker environment resolved by the loader.')

  const { threadDispatcher } = await setDispatcher(runtimeConfig)
  setUndiciThreadInterceptor(threadDispatcher.interceptor)

  const inspectorOptions = workerData.inspectorOptions

  if (inspectorOptions) {
    for (let i = 0; !inspector.url(); i++) {
      inspector.open(inspectorOptions.port + i, inspectorOptions.host, inspectorOptions.breakFirstLine)
    }

    const url = new URL(inspector.url())

    url.protocol = 'http'
    url.pathname = '/json/list'

    const res = await fetch(url)
    const [{ devtoolsFrontendUrl }] = await res.json()

    console.log(`For ${applicationConfig.id} debugger open the following in chrome: "${devtoolsFrontendUrl}"`)
  }

  // Create the application
  // Add idLabel to metrics config to determine which label name to use (defaults to applicationId)
  const metricsConfig = runtimeConfig.metrics
    ? {
        ...runtimeConfig.metrics,
        idLabel: runtimeConfig.metrics.applicationLabel || 'applicationId'
      }
    : runtimeConfig.metrics

  const controller = new Controller(
    runtimeConfig,
    applicationConfig,
    workerData.worker.index,
    metricsConfig
  )

  const sharedContext = new SharedContext()
  updateGlobals({
    sharedContext: {
      get: () => sharedContext.get(),
      update: (...args) => sharedContext.update(...args)
    }
  })

  // Setup interaction with the parent before loading the application so plugins
  // can register messaging handlers during their initialization.
  const itc = await setupITC(controller, applicationConfig, threadDispatcher, sharedContext)
  updateGlobals({ itc })

  if (workerData.sharedHealth) {
    updateGlobals({ applicationsHealth: createApplicationsHealth(workerData.sharedHealth, itc) })
  }

  await controller.init(cleanup)

  controller.on('started', () => {
    if (compileCacheEnabled) {
      scheduleCompileCacheFlush(getLogger(), flushed => {
        getITC().notify('compile-cache:flushed', { flushed, source: 'worker' })
      })
    } else if (compileCacheRequested) {
      getITC().notify('compile-cache:unavailable', { source: 'worker' })
    }
  })

  if (runtimeConfig.basePath) {
    const meta = await controller.capability.getMeta()
    if (!meta.gateway?.wantsAbsoluteUrls) {
      stripBasePath(runtimeConfig.basePath)
    }
  }

  // Setup management client for privileged applications
  if (applicationConfig.management) {
    const mgmtEnabled =
      typeof applicationConfig.management === 'boolean'
        ? applicationConfig.management
        : applicationConfig.management.enabled !== false

    if (mgmtEnabled) {
      const { ManagementClient } = await import('./management.js')
      const ops = typeof applicationConfig.management === 'object' ? applicationConfig.management.operations : undefined
      updateGlobals({ management: new ManagementClient(ops) })
    }
  }

  const sendHealthSignal = initHealthSignalsApi({
    workerId: workerData.worker.id,
    applicationId: applicationConfig.id
  })

  // When health.maxEventLoopDelay or health.maxEventLoopDelayP99 are
  // configured, sample the event loop delay and report it as a health
  // signal: the main thread evaluates it as part of the health checks and it
  // is exposed on the health metrics event.
  const maxEventLoopDelay = Number(applicationConfig.health?.maxEventLoopDelay ?? runtimeConfig.health?.maxEventLoopDelay)
  const maxEventLoopDelayP99 = Number(
    applicationConfig.health?.maxEventLoopDelayP99 ?? runtimeConfig.health?.maxEventLoopDelayP99
  )

  if (
    (Number.isFinite(maxEventLoopDelay) && maxEventLoopDelay > 0) ||
    (Number.isFinite(maxEventLoopDelayP99) && maxEventLoopDelayP99 > 0)
  ) {
    startEventLoopDelayMonitor(sendHealthSignal)
  }

  itc.notify('init')
}

function stripBasePath (basePath) {
  const kBasePath = Symbol('kBasePath')
  const absoluteUrlPattern = /^https?:\/\//i

  function prependBasePath (value) {
    // Absolute and protocol-relative URLs (RFC 7231 Location) must not be rewritten
    if (typeof value !== 'string' || absoluteUrlPattern.test(value) || value.startsWith('//') || value.startsWith(basePath)) {
      return value
    }

    return basePath + value
  }

  subscribe('http.server.request.start', ({ request, response }) => {
    if (request.url.startsWith(basePath)) {
      request.url = request.url.slice(basePath.length)

      if (request.url.charAt(0) !== '/') {
        request.url = '/' + request.url
      }

      if (response) {
        response[kBasePath] = basePath
      }
    }
  })

  const originWriteHead = ServerResponse.prototype.writeHead
  const originSetHeader = ServerResponse.prototype.setHeader

  ServerResponse.prototype.writeHead = function (statusCode, statusMessage, headers) {
    if (this[kBasePath] !== undefined) {
      if (headers === undefined && typeof statusMessage === 'object') {
        headers = statusMessage
        statusMessage = undefined
      }

      if (headers) {
        for (const key in headers) {
          if (key.toLowerCase() === 'location') {
            headers[key] = prependBasePath(headers[key])
          }
        }
      }
    }

    return originWriteHead.call(this, statusCode, statusMessage, headers)
  }

  ServerResponse.prototype.setHeader = function (name, value) {
    if (this[kBasePath] && name.toLowerCase() === 'location') {
      value = prependBasePath(value)
    }
    originSetHeader.call(this, name, value)
  }
}

patchLogging()

// No need to catch this because there is the unhadledRejection handler on top.
main()
