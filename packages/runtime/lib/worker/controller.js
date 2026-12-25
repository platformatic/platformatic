import { configurationFileNames } from '@platformatic/foundation/loader'
import {
  ensureLoggableError,
  FileWatcher,
  kHandledError,
  loadConfigurationModule
} from '@platformatic/foundation'
import {
  getLogger,
  getOnActiveResourcesEventLoop,
  getOnHttpStatsConnected,
  getOnHttpStatsFree,
  getOnHttpStatsPending,
  getOnHttpStatsQueued,
  getOnHttpStatsRunning,
  getOnHttpStatsSize
} from '@platformatic/globals'
import { importCapabilityPackage } from '@platformatic/basic'
import debounce from 'debounce'
import { EventEmitter } from 'node:events'
import { getCompileCacheDir } from 'node:module'
import { resolve } from 'node:path'
import { getActiveResourcesInfo } from 'node:process'
import { workerData } from 'node:worker_threads'
import { getGlobalDispatcher } from 'undici'
import {
  ApplicationAlreadyStartedError,
  exitCodes,
  InvalidApplicationModuleError,
  RuntimeNotStartedError
} from '../errors.js'
import { getApplicationUrl } from '../utils.js'
import { installGlobalDispatcher, refreshGlobalDispatcher } from './interceptors.js'

function fetchApplicationUrl (applications, key) {
  // Only named application placeholders may fall back to a mesh URL.
  for (const application of applications) {
    const name = application.id.toUpperCase().replaceAll(/[^A-Z0-9_]/g, '_')
    if (key === `PLT_${name}_URL`) {
      return getApplicationUrl(application.id)
    }
  }

  return null
}

function handleUnhandled (app, event, listeners, timeout, err, ...args) {
  const label = `worker ${workerData.worker.index} of the application "${workerData.applicationConfig.id}"`

  const logger = getLogger()
  logger.error({ err: ensureLoggableError(err) }, `The ${label} threw an ${event} event.`)

  // Give some time to the listeners, logger and ITC notifications to land before shutting down
  setTimeout(() => process.exit(exitCodes.PROCESS_UNHANDLED_ERROR), timeout)

  for (const listener of listeners) {
    try {
      listener(err, ...args)
    } catch (err) {
      logger.error({ err: ensureLoggableError(err) }, `${event} error listener failed.`)
    }
  }

  app.stop().catch(err => {
    logger.debug({ err: ensureLoggableError(err) }, `Stopping the ${label} after the ${event} event failed.`)
  })
}

export class Controller extends EventEmitter {
  #starting
  #started
  #watch
  #fileWatcher
  #debouncedRestart
  #context

  constructor (runtimeConfig, applicationConfig, workerId, metricsConfig) {
    super()
    this.runtimeConfig = runtimeConfig
    this.applicationConfig = applicationConfig
    this.applicationId = this.applicationConfig.id
    this.workerId = workerId
    this.#watch = !!runtimeConfig.watch
    this.#starting = false
    this.#started = false
    this.capability = null
    this.#fileWatcher = null

    this.#context = {
      controller: this,
      runtimeConfig: this.runtimeConfig,
      applicationConfig: this.applicationConfig,
      applicationId: this.applicationId,
      workerId: this.workerId,
      directory: this.applicationConfig.path,
      sourcePath: this.applicationConfig.sourcePath,
      dependencies: this.applicationConfig.dependencies,
      isProduction: this.applicationConfig.isProduction,
      tracingConfig: this.applicationConfig.tracing,
      loggerConfig: runtimeConfig.logger,
      metricsConfig,
      worker: workerData?.worker,
      resourceLimits: workerData?.resourceLimits,
      hasManagementApi: !!runtimeConfig.managementApi,
      onMissingEnv: fetchApplicationUrl.bind(null, runtimeConfig.applications ?? [applicationConfig]),
      strictEnv: runtimeConfig.strictEnv
    }
  }

  getStatus () {
    if (this.#starting) return 'starting'
    if (this.#started) return 'started'
    return 'stopped'
  }

  async updateContext (context) {
    this.#context = { ...this.#context, ...context }
    if (this.capability) {
      await this.capability.updateContext(context)
    }
  }

  async updateMetricsConfig (metricsConfig) {
    this.#context.metricsConfig = metricsConfig
    if (this.capability && typeof this.capability.updateMetricsConfig === 'function') {
      await this.capability.updateMetricsConfig(metricsConfig)
    }
  }

  // Note: capability's init() is executed within start
  async init (cleanupHandlers) {
    try {
      const appConfig = this.applicationConfig

      if (appConfig.isProduction && !process.env.NODE_ENV) {
        process.env.NODE_ENV = 'production'
      }

      /*
        The configuration was evaluated exactly once, main-side, and this worker receives the
        validated capability payload as data. There is no file to re-read and no schema to
        rediscover — which is the whole point, since re-parsing per worker meant an application
        with workers: 4 evaluated user code five times and could reach five different answers.

        The capability is imported through the canonical resolution order, application-scoped first,
        so the copy that runs here is the copy whose schema validated the payload main-side. When the
        entry names an npm module, that module is the capability, resolved the same way.
      */
      if (appConfig.resolvedConfig) {
        const pkg = await importCapabilityPackage(appConfig.path, appConfig.module, {
          runtimeScope: import.meta.filename
        })

        // A module application names its capability directly. If that package exports no `create`,
        // name it rather than letting the call below throw a bare "pkg.create is not a function".
        if (appConfig.module && typeof pkg.create !== 'function') {
          throw new InvalidApplicationModuleError(appConfig.module)
        }

        /*
          `resolved` says this object has already been through the loader: its environment was
          layered main-side, it holds no placeholders, and it has been validated against this
          capability's schema. It is what tells the capability apart from an embedder handing over
          an object nobody has checked, which still gets validated on the way in.
        */
        this.capability = await pkg.create(appConfig.path, appConfig.resolvedConfig, {
          ...this.#context,
          resolved: true
        })
      } else {
        /*
          No payload at all, which the loader does not produce -- `prepareRuntimeApplication` gives
          every entry a `resolvedConfig`, an empty object where there is nothing to say. What is
          left here is an embedder constructing a Controller by hand, and the bundled base
          capability is the answer for that: there is no configuration file to look for, because the
          runtime decides that main-side and hands the result over.
        */
        const pkg = await loadConfigurationModule(resolve(import.meta.dirname, '../..'), {}, '@platformatic/basic')
        this.capability = await pkg.create(appConfig.path, {}, this.#context)
      }

      this.#updateDispatcher()

      if (cleanupHandlers) {
        cleanupHandlers()
      }

      let exitOnUnhandledErrors = this.runtimeConfig.exitOnUnhandledErrors

      if (exitOnUnhandledErrors === true || typeof exitOnUnhandledErrors === 'undefined') {
        exitOnUnhandledErrors = 100
      }

      if (typeof exitOnUnhandledErrors === 'number' && exitOnUnhandledErrors > 0) {
        this.#setupHandlers(exitOnUnhandledErrors)
      }
    } catch (err) {
      if (err.validationErrors) {
        const logger = getLogger()
        logger.error({ err: ensureLoggableError(err) }, 'The application threw a validation error.')

        throw err
      } else {
        this.#logAndThrow(err)
      }
    }
  }

  async start () {
    if (this.#starting || this.#started) {
      throw new ApplicationAlreadyStartedError()
    }

    this.#starting = true

    try {
      await this.capability.init?.()

      this.emit('init')
    } catch (err) {
      this.#logAndThrow(err)
    }

    if (this.capability.status === 'stopped') {
      return
    }

    this.emit('starting')

    // Resolve the watch config before start so a failure still aborts startup,
    // but do not start the watcher yet. File activity during start (custom
    // commands, compilers, delayed fs events on Windows from files just
    // copied into the application folder) would otherwise emit a spurious
    // "changed" event. For entrypoints that bind listen(0), the reload
    // picks a new port and the URL returned by runtime.start() goes stale.
    let watchConfig = null
    if (this.#watch) {
      watchConfig = await this.capability.getWatchConfig()

      if (watchConfig.enabled !== false) {
        /* c8 ignore next 4 */
        this.#debouncedRestart = debounce(() => {
          this.capability.log({ message: 'files changed', level: 'debug' })
          this.emit('changed')
        }, 100) // debounce restart for 100ms
      }
    }

    try {
      await this.capability.start()
      if (refreshGlobalDispatcher()) {
        this.#updateDispatcher()
      }
      /* c8 ignore next 5 */
    } catch (err) {
      this.emit('start:error', err)

      this.capability.log({ message: err.message, level: 'debug' })
      this.#starting = false
      throw err
    }

    this.#started = true
    this.#starting = false

    if (watchConfig && watchConfig.enabled !== false) {
      this.#startFileWatching(watchConfig)
    }

    this.emit('started')
  }

  getUrl () {
    return this.capability.getUrl()
  }

  async stop (force = false, dependents = [], shutdownTimeout) {
    if (!force && (!this.#started || this.#starting)) {
      throw new RuntimeNotStartedError()
    }

    this.emit('stopping')

    await this.#stopFileWatching()
    await this.capability.waitForDependentsStop(dependents)
    this.capability.shutdownTimeout = shutdownTimeout
    await this.capability.stop()

    this.#started = false
    this.#starting = false

    this.emit('stopped')
  }

  async getMetrics ({ format }) {
    const dispatcher = getGlobalDispatcher()
    const onHttpStatsFree = getOnHttpStatsFree({ throwOnMissing: false })

    if (onHttpStatsFree && dispatcher?.stats) {
      const onHttpStatsConnected = getOnHttpStatsConnected({ throwOnMissing: false })
      const onHttpStatsPending = getOnHttpStatsPending({ throwOnMissing: false })
      const onHttpStatsQueued = getOnHttpStatsQueued({ throwOnMissing: false })
      const onHttpStatsRunning = getOnHttpStatsRunning({ throwOnMissing: false })
      const onHttpStatsSize = getOnHttpStatsSize({ throwOnMissing: false })

      for (const url in dispatcher.stats) {
        const { free, connected, pending, queued, running, size } = dispatcher.stats[url]
        onHttpStatsFree(url, free || 0)
        onHttpStatsConnected?.(url, connected || 0)
        onHttpStatsPending?.(url, pending || 0)
        onHttpStatsQueued?.(url, queued || 0)
        onHttpStatsRunning?.(url, running || 0)
        onHttpStatsSize?.(url, size || 0)
      }
    }
    const onActiveResourcesEventLoop = getOnActiveResourcesEventLoop({ throwOnMissing: false })
    if (onActiveResourcesEventLoop) {
      onActiveResourcesEventLoop(getActiveResourcesInfo().length)
    }
    return this.capability.getMetrics({ format })
  }

  async getHealth () {
    const currentELU = performance.eventLoopUtilization()
    const { heapUsed, heapTotal } = process.memoryUsage()

    return {
      currentELU,
      heapUsed,
      heapTotal
    }
  }

  #startFileWatching (watch) {
    if (this.#fileWatcher) {
      return
    }

    /*
      The application's own configuration file is not the worker's to watch. The runtime evaluates
      configuration once, main-side, and watches every file that evaluation read -- so a change to
      one is a configuration change and the runtime reloads for it.

      Watching it here as well meant both fired for a single edit: the runtime tore itself down and
      rebuilt while this worker restarted the same application, and the rebuilt runtime could not
      bind its management socket because the one it replaced had not released it yet.
    */
    const fileWatcher = new FileWatcher({
      path: watch.path,
      /* c8 ignore next 2 */
      allowToWatch: watch?.allow,
      watchIgnore: [...(watch?.ignore || []), ...configurationFileNames],
      // Cache flushes are runtime output, not source edits. Cover both worker and command caches,
      // including an already-enabled cache inherited from the environment.
      watchIgnorePaths: [
        getCompileCacheDir(),
        resolve(this.applicationConfig.path, '.plt', 'compile-cache'),
        this.applicationConfig.compileCache?.directory ?? this.runtimeConfig.compileCache?.directory,
        this.capability.config?.compileCache?.directory
      ].filter(Boolean)
    })

    fileWatcher.on('update', this.#debouncedRestart)

    fileWatcher.startWatching()
    this.capability.log({ message: 'start watching files', level: 'debug' })
    this.#fileWatcher = fileWatcher
  }

  async #stopFileWatching () {
    const watcher = this.#fileWatcher

    if (watcher) {
      this.capability.log({ message: 'stop watching files', level: 'debug' })
      await watcher.stopWatching()
      this.#fileWatcher = null
    }
  }

  #logAndThrow (err) {
    const logger = getLogger()
    logger.error(
      { err: ensureLoggableError(err) },
      err[kHandledError] ? err.message : 'The application threw an error.'
    )

    throw err
  }

  #updateDispatcher () {
    const tracingConfig = this.#context.tracingConfig
    const telemetryId = tracingConfig?.applicationName

    const interceptor = dispatch => {
      return function InterceptedDispatch (opts, handler) {
        if (telemetryId) {
          opts.headers = {
            ...opts.headers,
            'x-plt-telemetry-id': telemetryId
          }
        }
        return dispatch(opts, handler)
      }
    }

    const dispatcher = getGlobalDispatcher().compose(interceptor)

    installGlobalDispatcher(dispatcher)
  }

  #setupHandlers (timeout) {
    const unhandledListeners = { uncaughtException: [], unhandledRejection: [] }

    process.on(
      'uncaughtException',
      handleUnhandled.bind(null, this, 'uncaughtException', unhandledListeners.uncaughtException, timeout)
    )
    process.on(
      'unhandledRejection',
      handleUnhandled.bind(null, this, 'unhandledRejection', unhandledListeners.unhandledRejection, timeout)
    )

    process.on('newListener', (event, listener) => {
      if (event === 'uncaughtException' || event === 'unhandledRejection') {
        unhandledListeners[event].push(listener)

        process.nextTick(() => {
          process.removeListener(event, listener)
        })
      }
    })
  }
}
