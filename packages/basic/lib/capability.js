import {
  buildPinoOptions,
  deepmerge,
  ensureError,
  executeWithTimeout,
  features,
  kHandledError,
  kMetadata,
  kTimeout
} from '@platformatic/foundation'
import { getITC, getPrometheus, getTracingReady, updateGlobals } from '@platformatic/globals'
import {
  clearRegistry,
  client,
  collectThreadMetrics,
  ensureMetricsGroup,
  openTelemetryITCMessage,
  setupOtlpExporter
} from '@platformatic/metrics'
import { addPinoInstrumentation } from '@platformatic/tracing'
import { parseCommandString } from 'execa'
import { spawn } from 'node:child_process'
import { tracingChannel } from 'node:diagnostics_channel'
import EventEmitter, { once } from 'node:events'
import { existsSync } from 'node:fs'
import { platform } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { workerData } from 'node:worker_threads'
import pino from 'pino'
import { ApplicationShutdownTimeoutError, NonZeroExitCode } from './errors.js'
import { buildAdditionalServerOptions, cleanBasePath, importFile } from './utils.js'
import { ChildManager } from './worker/child-manager.js'

/*
  How a worker serves, as opposed to whether it is running: `listening` on a real port, `meshOnly`
  reachable through the mesh with no port of its own, `background` serving no HTTP at all, and
  `inactive` serving nothing when it was expected to. Reported by getServingState and collected by
  the runtime; a capability that overrides getServingState returns one of these.
*/
export const servingState = Object.freeze({
  listening: 'listening',
  meshOnly: 'mesh-only',
  background: 'background',
  inactive: 'inactive'
})

export class BaseCapability extends EventEmitter {
  status
  type
  version
  root
  config
  context
  standardStreams

  applicationId
  workerId
  tracingConfig
  serverConfig
  reuseTcpPorts
  openapiSchema
  graphqlSchema
  connectionString
  basePath
  isProduction
  dependencies
  customHealthCheck
  customReadinessCheck
  clientWs
  runtimeConfig
  stdout
  stderr
  subprocessTerminationSignal
  logger
  metricsRegistry
  otlpBridge

  #processSpawner
  #subprocessStarted
  #metricsCollected
  #pendingDependenciesWaits
  #reuseTcpPortsSubscribers
  #closing

  constructor (type, version, root, config, context, standardStreams = {}) {
    super()

    this.status = ''
    this.type = type
    this.version = version
    this.root = root
    this.config = config
    this.context = context ?? {}
    this.applicationConfig = this.context.applicationConfig ?? this.config.runtime?.application ?? {}
    this.context.worker ??= { count: 1, index: 0 }
    this.standardStreams = standardStreams

    this.applicationId = this.context.applicationId
    this.workerId = this.context.worker.index
    this.tracingConfig = this.context.tracingConfig
    this.serverConfig = deepmerge({}, config.server ?? {})
    this.openapiSchema = null
    this.graphqlSchema = null
    this.connectionString = null
    this.basePath = null
    this.isProduction = this.context.isProduction
    this.dependencies = this.context.dependencies ?? []
    this.customHealthCheck = null
    this.customReadinessCheck = null
    this.clientWs = null
    this.runtimeConfig = deepmerge(this.context?.runtimeConfig ?? {}, workerData?.config ?? {})
    this.stdout = standardStreams?.stdout ?? process.stdout
    this.stderr = standardStreams?.stderr ?? process.stderr
    this.subprocessTerminationSignal = 'SIGINT'
    this.logger = this._initializeLogger()
    const reuseTcpPorts = [
      this.config.reuseTcpPorts,
      this.applicationConfig.reuseTcpPorts,
      this.runtimeConfig.reuseTcpPorts
    ]
    this.reuseTcpPorts = !reuseTcpPorts.includes(false) && reuseTcpPorts.includes(true) && features.node.reusePort
    // True by default, can be overridden in subclasses. If false, it takes precedence over the runtime configuration
    this.exitOnUnhandledErrors = true

    // Track if graceful shutdown is in progress
    this.#closing = false

    // Listen for controller 'stopping' event to initiate graceful shutdown early
    if (this.context.controller) {
      this.context.controller.once('stopping', () => {
        this.setClosing()
      })
    }

    // Setup globals
    this.registerGlobals({
      capability: this,
      applicationId: this.applicationId,
      workerId: this.workerId,
      logLevel: this.logger.level,
      // Always use URL to avoid serialization problem in Windows
      root: pathToFileURL(this.root).toString(),
      setOpenapiSchema: this.setOpenapiSchema.bind(this),
      setGraphqlSchema: this.setGraphqlSchema.bind(this),
      setConnectionString: this.setConnectionString.bind(this),
      setBasePath: this.setBasePath.bind(this),
      runtimeConfig: this.runtimeConfig,
      applicationConfig: this.context.applicationConfig ?? null,
      runtimeBasePath: this.runtimeConfig?.basePath ?? null,
      invalidateHttpCache: this.#invalidateHttpCache.bind(this),
      setCustomHealthCheck: this.setCustomHealthCheck.bind(this),
      setCustomReadinessCheck: this.setCustomReadinessCheck.bind(this),
      notifyConfig: this.notifyConfig.bind(this),
      logger: this.logger,
      reuseTcpPorts: this.reuseTcpPorts
    })

    // Unlike disabling collection at runtime, opting out of the registry is permanent.
    if (this.context.registerMetrics !== false) {
      const prometheus = getPrometheus({ throwOnMissing: false })
      if (prometheus) {
        this.metricsRegistry = prometheus.registry
      } else {
        this.metricsRegistry = new client.Registry()
        this.registerGlobals({ prometheus: { client, registry: this.metricsRegistry } })
      }
    }

    this.otlpBridge = null
    this.#metricsCollected = false
    this.#pendingDependenciesWaits = new Set()
  }

  async init () {
    if (this.status) {
      return
    }

    // Wait for explicit dependencies to start
    await this.waitForDependenciesStart(this.dependencies)

    if (this.status === 'stopped') {
      return
    }

    await this.updateContext()
    this.updateStatus('init')
    this.status = 'init'
  }

  getDependencies () {
    return this.dependencies ?? []
  }

  updateStatus (status) {
    this.status = status
    this.emit(status)
  }

  updateContext (_context) {
    // No-op by default
  }

  async updateMetricsConfig (metricsConfig) {
    if (!this.metricsRegistry) {
      return
    }

    // Transform applicationLabel to idLabel (same transformation as in worker/main.js)
    const normalizedConfig = {
      ...metricsConfig,
      idLabel: metricsConfig.applicationLabel || 'applicationId'
    }
    this.context.metricsConfig = normalizedConfig

    // Stop the old exporter before clearing its registry or creating a replacement.
    if (this.otlpBridge) {
      this.otlpBridge.stop()
      this.otlpBridge = null
    }

    // If running in subprocess mode, send the update to the child process
    if (this.childManager && this.clientWs) {
      await this.childManager.send(this.clientWs, 'updateMetricsConfig', {
        applicationId: this.applicationId,
        workerId: this.workerId,
        metricsConfig: { defaultMetrics: true, httpMetrics: true, ...normalizedConfig }
      })
      return
    }

    // Clear the registry to stop background collection and allow label changes.
    // This will lose all previously collected metrics.
    clearRegistry(this.metricsRegistry)

    if (metricsConfig.enabled !== false) {
      this.#metricsCollected = false
      await this._collectMetrics()
    }
  }

  async start () {
    if (this.status !== '' && this.status !== 'init') {
      return
    }

    this.updateStatus('starting')

    try {
      await this.#setupSharedStartResources()
      const result = await this._start()
      this.updateStatus('started')
      return result
    } catch (error) {
      // Do not emit Node.js' special "error" event without a listener.
      this.status = 'error'
      throw error
    }
  }

  async stop () {
    if (this.status !== 'started') {
      return
    }

    this.updateStatus('stopping')

    try {
      await this.#cleanupSharedResources()
      const result = await this._stop()
      this.updateStatus('stopped')
      return result
    } catch (error) {
      // Do not emit Node.js' special "error" event without a listener.
      this.status = 'error'
      throw error
    }
  }

  build () {
    // No-op by default
  }

  // Alias for stop
  close () {
    return this.stop()
  }

  inject () {
    throw new Error('BaseCapability.inject must be overriden by the subclasses')
  }

  async waitForDependenciesStart (dependencies = []) {
    const itc = getITC({ throwOnMissing: false })
    if (!itc) {
      return
    }

    const pending = new Set(dependencies)

    // Ask the runtime the status of the dependencies and don't wait if they are already started
    const workers = await itc.send('getWorkers')

    for (const worker of Object.values(workers)) {
      if (this.dependencies.includes(worker.application) && worker.status === 'started') {
        pending.delete(worker.application)
      }
    }

    if (!pending.size) {
      return
    }

    this.logger.info({ dependencies: Array.from(pending) }, 'Waiting for dependencies to start.')

    const { promise, resolve, reject } = Promise.withResolvers()

    function runtimeEventHandler ({ event, payload: [payload] }) {
      if (event !== 'application:worker:started') {
        return
      }

      pending.delete(payload.application)

      if (pending.size === 0) {
        cleanupEvents()
        resolve()
      }
    }

    function stopHandler () {
      cleanupEvents()

      const error = new Error('One of the service dependencies was unable to start.')
      error.dependencies = dependencies
      error[kHandledError] = true
      reject(error)
    }

    const cleanupEvents = () => {
      itc.removeListener('runtime:event', runtimeEventHandler)
      this.context.controller.removeListener('stopping', stopHandler)
      this.#pendingDependenciesWaits.delete(promise)
    }

    itc.on('runtime:event', runtimeEventHandler)
    this.context.controller.on('stopping', stopHandler)
    this.#pendingDependenciesWaits.add(promise)

    return promise
  }

  async waitForDependentsStop (dependents = []) {
    const itc = getITC({ throwOnMissing: false })
    if (!itc) {
      return
    }

    // Ask the runtime the status of the dependents and wait only for those that are not stopped
    const workers = await itc.send('getWorkers')
    const pending = new Set()

    for (const worker of Object.values(workers)) {
      if (dependents.includes(worker.application) && worker.status !== 'stopped' && worker.status !== 'exited') {
        pending.add(worker.application)
      }
    }

    if (!pending.size) {
      return
    }

    this.logger.info({ dependents: Array.from(pending) }, 'Waiting for dependents to stop.')

    const { promise, resolve } = Promise.withResolvers()

    function runtimeEventHandler ({ event, payload: [payload] }) {
      if (event !== 'application:worker:stopped') {
        return
      }

      pending.delete(payload.application)

      if (pending.size === 0) {
        itc.removeListener('runtime:event', runtimeEventHandler)
        resolve()
      }
    }

    itc.on('runtime:event', runtimeEventHandler)
    return promise
  }

  getUrl () {
    return this.url
  }

  async getConfig (includeMeta = false) {
    if (includeMeta) {
      return this.config
    }

    const { [kMetadata]: _, ...config } = this.config
    return config
  }

  async getEnv () {
    return this.config[kMetadata].env
  }

  async getWatchConfig () {
    const config = this.config

    const enabled = config.watch?.enabled !== false

    if (!enabled) {
      return { enabled, path: this.root }
    }

    return {
      enabled,
      path: this.root,
      allow: config.watch?.allow,
      ignore: config.watch?.ignore
    }
  }

  async getInfo () {
    return { type: this.type, version: this.version, dependencies: this.dependencies }
  }

  /*
    See servingState for what the values mean.

    getDispatchTarget cannot answer this — its fallback returns the capability whenever there is no
    URL, whether the start method built a dispatcher or returned without building anything — so this
    is a contract a capability implements rather than something the runtime can infer.

    The default is deliberately pessimistic. A capability that neither declares servesWithoutPort
    nor overrides this is one nothing in the system can vouch for, and of the two ways to be wrong,
    under-reporting a working application is the recoverable one: over-reporting prints a mesh
    address that answers nothing.
  */
  getServingState () {
    return this.url ? servingState.listening : servingState.inactive
  }

  getDispatchFunc () {
    return this
  }

  async getDispatchTarget () {
    return this.getUrl() ?? (await this.getDispatchFunc())
  }

  getMeta ({ includeConnection = false, ...gateway } = {}) {
    if (includeConnection) {
      gateway.tcp = typeof this.url !== 'undefined'
      gateway.url = this.url
    }

    if (this.childManager) {
      gateway.childProcess = true
    }

    return {
      gateway: {
        wantsAbsoluteUrls: false,
        ...gateway
      }
    }
  }

  async getMetrics ({ format } = {}) {
    if (!this.metricsRegistry) {
      return format === 'json' ? [] : ''
    }

    if (this.childManager && this.clientWs) {
      return this.childManager.send(this.clientWs, 'getMetrics', { format })
    }

    return format === 'json' ? await this.metricsRegistry.getMetricsAsJSON() : await this.metricsRegistry.metrics()
  }

  async getOpenapiSchema () {
    return this.openapiSchema
  }

  async getGraphqlSchema () {
    return this.graphqlSchema
  }

  setOpenapiSchema (schema) {
    this.openapiSchema = schema
  }

  setGraphqlSchema (schema) {
    this.graphqlSchema = schema
  }

  setCustomHealthCheck (fn) {
    this.customHealthCheck = fn
  }

  setCustomReadinessCheck (fn) {
    this.customReadinessCheck = fn
  }

  async getCustomHealthCheck () {
    if (!this.customHealthCheck) {
      return true
    }
    return await this.customHealthCheck()
  }

  async getCustomReadinessCheck () {
    if (!this.customReadinessCheck) {
      return true
    }
    return await this.customReadinessCheck()
  }

  setConnectionString (connectionString) {
    this.connectionString = connectionString
  }

  setBasePath (basePath) {
    this.basePath = basePath
  }

  async log ({ message, level }) {
    const logLevel = level ?? 'info'
    this.logger[logLevel](message)
  }

  registerGlobals (globals) {
    updateGlobals(globals)
  }

  verifyOutputDirectory (path) {
    if (this.isProduction && !existsSync(path)) {
      throw new Error(
        `Cannot access directory '${path}'. Please run the 'build' command before running in production mode.`
      )
    }
  }

  get closing () {
    return this.#closing
  }

  setClosing () {
    if (this.#closing) return
    this.#closing = true
    this.emit('closing')

    // Forward to child process if using childManager
    if (this.childManager && this.clientWs) {
      this.childManager.send(this.clientWs, 'setClosing', {}).catch(() => {})
    }
  }

  async buildWithCommand (command, basePath, opts = {}) {
    const { loader, loaderOptions, scripts, context, disableChildManager } = opts
    const displayCommand = Array.isArray(command) ? command.join(' ') : command

    this.logger.debug(`Executing "${displayCommand}" ...`)

    const baseContext = await this.getChildManagerContext(basePath)
    this.childManager = disableChildManager
      ? null
      : new ChildManager({
        logger: this.logger,
        loader,
        loaderOptions,
        scripts,
        context: { ...baseContext, isBuilding: true, ...context }
      })

    try {
      await this.childManager?.inject()

      const subprocess = await this.spawn(command)
      const [exitCode] = await once(subprocess, 'exit')

      if (exitCode !== 0) {
        const error = new NonZeroExitCode(exitCode)
        error.exitCode = exitCode
        throw error
      }
    } finally {
      await this.childManager?.eject()
      await this.childManager?.close()
      this.childManager = null
    }
  }

  async startWithCommand (command, loader, scripts, { urlFromScript = false, loaderOptions } = {}) {
    const config = this.config
    const basePath = config.application?.basePath ? cleanBasePath(config.application?.basePath) : ''

    const context = await this.getChildManagerContext(basePath)
    this.childManager = new ChildManager({
      logger: this.logger,
      loader,
      loaderOptions,
      context,
      scripts,
      urlFromScript
    })

    this.setupChildManagerEventsForwarding(this.childManager)
    try {
      await this.childManager.inject()
      this.subprocess = await this.spawn(command)
      this.#subprocessStarted = true
      // Let the runtime know this worker hosts a child process so it reads
      // health metrics via ITC instead of from the coordinator thread handle.
      const itc = getITC({ throwOnMissing: false })
      if (itc) {
        const pid = this.subprocess.pid
        itc.notify('subprocess:started', { pid })
        this.subprocess.once('exit', () => {
          itc.notify('subprocess:exited', { pid })
        })
      }
    } catch (e) {
      this.childManager.close()

      if (e.code === 'ENOENT') {
        const displayCommand = Array.isArray(command) ? command.join(' ') : command
        throw new Error(`Cannot execute command "${displayCommand}": executable not found`)
      } else {
        throw e
      }
    } finally {
      await this.childManager.eject()
    }

    // If the process exits prematurely, terminate the thread with the same code.
    // When the child is killed by a signal (V8 FATAL/SIGABRT, OOM SIGKILL, native
    // segfault, etc.) Node invokes the listener with code=null and signal set —
    // propagate those as a non-zero exit so the runtime can replace the worker
    // promptly instead of waiting for ELU/heap monitoring to flag it unhealthy.
    this.subprocess.on('exit', (code, signal) => {
      if (!this.#subprocessStarted) {
        return
      }
      if (typeof code === 'number' && code !== 0) {
        this.childManager.close()
        process.exit(code)
      } else if (signal) {
        this.childManager.close()
        process.exit(1)
      }
    })

    const [url, clientWs] = await once(this.childManager, 'url')

    this.url = this._getEntrypointUrl(url)
    this.clientWs = clientWs

    await this._collectMetrics()
  }

  async stopCommand () {
    if (!this.subprocess) {
      return
    }

    const shutdownTimeout = this.shutdownTimeout ?? this.runtimeConfig.gracefulShutdown.application

    this.#subprocessStarted = false
    // Start the process-exit timeout before requesting application shutdown so the close request and exit share one budget.
    const exitPromise = executeWithTimeout(once(this.subprocess, 'exit'), shutdownTimeout)

    // Ask the child process to run its own shutdown sequence.
    let closeError
    let closeResult
    try {
      closeResult = await executeWithTimeout(
        this.childManager.send(this.clientWs, 'close', this.subprocessTerminationSignal),
        shutdownTimeout
      )
    } catch (error) {
      closeError = error.handlerError ? ensureError(error.handlerError) : error
    }

    if (closeResult === kTimeout) {
      closeError = new ApplicationShutdownTimeoutError()
    }

    // The IPC cleanup and natural process exit share the runtime's shutdown budget.
    /* c8 ignore next 10 */
    const res = await exitPromise

    if (res === kTimeout) {
      closeError ??= new ApplicationShutdownTimeoutError()
      this.subprocess.kill('SIGKILL')
    }

    // Close the manager
    await this.childManager.close()

    if (closeError) {
      throw closeError
    }
  }

  getChildManager () {
    return this.childManager
  }

  async getChildManagerContext (basePath) {
    const meta = await this.getMeta()

    // This is needed to correctly handle reusePort in child processes when using build
    if (this.reuseTcpPorts && !features.node.reusePort) {
      this.reuseTcpPorts = false
    }

    return {
      id: this.id,
      config: this.config,
      runtimeConfig: this.runtimeConfig,
      applicationConfig: this.context.applicationConfig ?? null,
      applicationId: this.applicationId,
      workerId: this.workerId,
      // Always use URL to avoid serialization problem in Windows
      root: pathToFileURL(this.root).toString(),
      basePath,
      logLevel: this.logger.level,
      reuseTcpPorts: this.reuseTcpPorts,
      runtimeBasePath: this.runtimeConfig?.basePath ?? null,
      wantsAbsoluteUrls: meta.gateway?.wantsAbsoluteUrls ?? false,
      exitOnUnhandledErrors: this.runtimeConfig.exitOnUnhandledErrors ?? true,
      host: this.serverConfig?.hostname ?? true,
      port: this.serverConfig && typeof this.serverConfig.port === 'number' ? this.serverConfig.port : true,
      additionalServerOptions: await buildAdditionalServerOptions(this.serverConfig, true),
      tracingConfig: this.tracingConfig,
      compileCache: this.config.compileCache ?? this.runtimeConfig?.compileCache,
      resourceLimits: this.context.resourceLimits
    }
  }

  setupChildManagerEventsForwarding (childManager) {
    childManager.on('config', config => {
      this.subprocessConfig = config
      this.notifyConfig(config)
    })

    childManager.on('connectionString', connectionString => {
      this.connectionString = connectionString
    })

    childManager.on('openapiSchema', schema => {
      this.openapiSchema = schema
    })

    childManager.on('graphqlSchema', schema => {
      this.graphqlSchema = schema
    })

    childManager.on('basePath', path => {
      this.basePath = path
    })

    childManager.on('event', event => {
      const itc = getITC({ throwOnMissing: false })
      if (itc) {
        itc.notify('event', event)
      }

      this.emit('application:worker:event:' + event.event, event.payload)
    })

    childManager.on('compile-cache:flushed', payload => {
      const itc = getITC({ throwOnMissing: false })
      if (itc) {
        itc.notify('compile-cache:flushed', payload)
      }
    })

    childManager.on('compile-cache:unavailable', () => {
      const itc = getITC({ throwOnMissing: false })
      if (itc) {
        itc.notify('compile-cache:unavailable')
      }
    })

    // Forward health signals from child process to runtime
    childManager.on('healthSignals', ({ workerId, signals }) => {
      const itc = getITC({ throwOnMissing: false })
      if (itc) {
        itc.send('sendHealthSignals', { workerId, signals })
      }
    })

    childManager.on(openTelemetryITCMessage, resourceMetrics => {
      const itc = getITC({ throwOnMissing: false })
      if (itc) {
        itc.notify(openTelemetryITCMessage, resourceMetrics)
      }
    })

    // This is not really important for the URL but sometimes it also a sign
    // that the process has been replaced and thus we need to update the client WebSocket
    childManager.on('url', (url, clientWs) => {
      this.url = this._getEntrypointUrl(url)
      this.clientWs = clientWs
    })
  }

  async spawn (command) {
    const isArrayCommand = Array.isArray(command)
    let [executable, ...args] = isArrayCommand ? command : parseCommandString(command)
    const hasChainedCommands =
      !isArrayCommand && (command.includes('&&') || command.includes('||') || command.includes(';'))

    // Use the current Node.js executable instead of relying on PATH lookup
    // This ensures subprocess uses the same Node.js version as the parent
    if (executable === 'node') {
      executable = process.execPath
      // Search for the command in node_modules if needed
    } else if (!isAbsolute(executable) && this.config.application?.preferLocalCommands) {
      const applicationExecutable = resolve(this.root, 'node_modules', '.bin', executable)
      const projectExecutable = resolve(process.cwd(), 'node_modules', '.bin', executable)

      if (existsSync(applicationExecutable)) {
        executable = applicationExecutable
      } else if (existsSync(projectExecutable)) {
        executable = projectExecutable
      }
    }

    const spawnOptions = { cwd: this.root }

    if (platform() === 'win32' && !isArrayCommand && executable !== process.execPath) {
      executable = command.replace(/^node\b/, process.execPath)
      args = []

      spawnOptions.shell = true
      spawnOptions.windowsVerbatimArguments = true
    } else if (!isArrayCommand) {
      spawnOptions.shell = hasChainedCommands
    }

    let subprocess
    if (this.config?.application?.processSpawner) {
      if (!this.#processSpawner) {
        const imported = await importFile(resolve(this.root, this.config.application.processSpawner))

        this.#processSpawner = imported.spawn ?? imported.default ?? imported

        if (typeof this.#processSpawner !== 'function') {
          throw new Error('processSpawner must export a function or a spawn function')
        }
      }

      subprocess = await this.#processSpawner(executable, args, spawnOptions, this.stdout, this.stderr)
    } else {
      subprocess = spawn(executable, args, spawnOptions)

      subprocess.stdout.setEncoding('utf8')
      subprocess.stderr.setEncoding('utf8')

      subprocess.stdout.pipe(this.stdout, { end: false })
      subprocess.stderr.pipe(this.stderr, { end: false })

      // Wait for the process to be started
      await new Promise((resolve, reject) => {
        subprocess.on('spawn', resolve)
        subprocess.on('error', reject)
      })
    }

    return subprocess
  }

  notifyConfig (config) {
    this.emit('config', config)
  }

  _initializeLogger () {
    const loggerOptions = deepmerge(this.runtimeConfig?.logger ?? {}, this.config?.logger ?? {})
    const pinoOptions = buildPinoOptions(
      loggerOptions,
      this.serverConfig?.logger,
      this.applicationId,
      this.workerId,
      this.context,
      this.root
    )

    if (loggerOptions.openTelemetryExporter && this.tracingConfig?.enabled !== false) {
      addPinoInstrumentation(pinoOptions)
    }

    return pino(pinoOptions, this.standardStreams?.stdout)
  }

  #setupSharedStartResources () {
    if (this.reuseTcpPorts) {
      if (!features.node.reusePort) {
        this.reuseTcpPorts = false
      } else {
        this.#reuseTcpPortsSubscribers = {
          asyncStart ({ options }) {
            options.reusePort = true
          }
        }

        tracingChannel('net.server.listen').subscribe(this.#reuseTcpPortsSubscribers)
      }
    }
  }

  async #cleanupSharedResources () {
    if (this.#pendingDependenciesWaits.size > 0) {
      await Promise.allSettled(this.#pendingDependenciesWaits)
    }

    if (this.#reuseTcpPortsSubscribers) {
      tracingChannel('net.server.listen').unsubscribe(this.#reuseTcpPortsSubscribers)
      this.#reuseTcpPortsSubscribers = null
    }

    if (this.metricsRegistry) {
      clearRegistry(this.metricsRegistry)
      this.#metricsCollected = false
    }

    // Stop OTLP bridge if running
    if (this.otlpBridge) {
      this.otlpBridge.stop()
      this.otlpBridge = null
    }
  }

  async _start () {}

  async _stop () {}

  async _collectMetrics () {
    if (!this.metricsRegistry || this.#metricsCollected) {
      return
    }

    this.#metricsCollected = true

    if (!this.context.metricsConfig || this.context.metricsConfig.enabled === false) {
      return
    }

    await this.#collectMetrics()
    this.#setHttpCacheMetrics()
    await this.#setupOtlpExporter()
  }

  _closeServer (server) {
    const { promise, resolve, reject } = Promise.withResolvers()

    server.close(error => {
      if (error) {
        return reject(error)
      }

      resolve()
    })

    return promise
  }

  _getEntrypointUrl (raw) {
    const url = new URL(raw)

    if (url.hostname === '[::]' || url.hostname === '0.0.0.0') {
      url.hostname = 'localhost'
    }

    return url.pathname === '/' && url.search === '' && url.hash === '' ? url.origin : url.toString()
  }

  async #collectMetrics () {
    const metricsConfig = {
      defaultMetrics: true,
      httpMetrics: true,
      ...this.context.metricsConfig
    }

    if (this.childManager && this.clientWs) {
      await this.childManager.send(this.clientWs, 'collectMetrics', {
        applicationId: this.applicationId,
        workerId: this.workerId,
        metricsConfig
      })
      return
    }

    // Use thread-specific metrics collection - process-level metrics are collected
    // and reported only once by the main runtime thread, without application labels.
    // See https://github.com/platformatic/platformatic/issues/3332.
    await collectThreadMetrics(this.applicationId, this.workerId, metricsConfig, this.metricsRegistry)
  }

  #setHttpCacheMetrics () {
    const { client, registry } = getPrometheus()

    // Metrics already registered, no need to register them again
    if (ensureMetricsGroup(registry, 'http.cache')) {
      return
    }

    const cacheHitMetric = new client.Counter({
      name: 'http_cache_hit_count',
      help: 'Number of http cache hits',
      registers: [registry]
    })

    const cacheMissMetric = new client.Counter({
      name: 'http_cache_miss_count',
      help: 'Number of http cache misses',
      registers: [registry]
    })

    const httpStatsFreeMetric = new client.Gauge({
      name: 'http_client_stats_free',
      help: 'Number of free (idle) http clients (sockets)',
      labelNames: ['dispatcher_stats_url'],
      registers: [registry]
    })
    const httpStatsConnectedMetric = new client.Gauge({
      name: 'http_client_stats_connected',
      help: 'Number of open socket connections',
      labelNames: ['dispatcher_stats_url'],
      registers: [registry]
    })
    const httpStatsPendingMetric = new client.Gauge({
      name: 'http_client_stats_pending',
      help: 'Number of pending requests across all clients',
      labelNames: ['dispatcher_stats_url'],
      registers: [registry]
    })
    const httpStatsQueuedMetric = new client.Gauge({
      name: 'http_client_stats_queued',
      help: 'Number of queued requests across all clients',
      labelNames: ['dispatcher_stats_url'],
      registers: [registry]
    })
    const httpStatsRunningMetric = new client.Gauge({
      name: 'http_client_stats_running',
      help: 'Number of currently active requests across all clients',
      labelNames: ['dispatcher_stats_url'],
      registers: [registry]
    })
    const httpStatsSizeMetric = new client.Gauge({
      name: 'http_client_stats_size',
      help: 'Number of active, pending, or queued requests across all clients',
      labelNames: ['dispatcher_stats_url'],
      registers: [registry]
    })
    const activeResourcesEventLoopMetric = new client.Gauge({
      name: 'active_resources_event_loop',
      help: 'Number of active resources keeping the event loop alive',
      registers: [registry]
    })
    updateGlobals({
      onHttpCacheHit () {
        cacheHitMetric.inc()
      },
      onHttpCacheMiss () {
        cacheMissMetric.inc()
      },
      onHttpStatsFree (url, val) {
        httpStatsFreeMetric.set({ dispatcher_stats_url: url }, val)
      },
      onHttpStatsConnected (url, val) {
        httpStatsConnectedMetric.set({ dispatcher_stats_url: url }, val)
      },
      onHttpStatsPending (url, val) {
        httpStatsPendingMetric.set({ dispatcher_stats_url: url }, val)
      },
      onHttpStatsQueued (url, val) {
        httpStatsQueuedMetric.set({ dispatcher_stats_url: url }, val)
      },
      onHttpStatsRunning (url, val) {
        httpStatsRunningMetric.set({ dispatcher_stats_url: url }, val)
      },
      onHttpStatsSize (url, val) {
        httpStatsSizeMetric.set({ dispatcher_stats_url: url }, val)
      },
      onActiveResourcesEventLoop (val) {
        activeResourcesEventLoopMetric.set(val)
      }
    })
  }

  async #setupOtlpExporter () {
    const metricsConfig = this.context.metricsConfig
    if (!metricsConfig || !metricsConfig.otlpExporter) {
      return
    }

    // For command-based (childManager) capabilities, metric collection is delegated to the
    // child process, which owns the populated registry (the parent's `metricsRegistry` stays
    // empty). The OTLP exporter is therefore set up inside the child over that registry.
    // Setting it up here would export the empty parent registry.
    // See https://github.com/platformatic/platformatic/issues/4848
    if (this.childManager && this.clientWs) {
      return
    }

    // Wait for telemetry to be ready before loading promotel to avoid race condition
    const tracingReady = getTracingReady({ throwOnMissing: false })
    if (tracingReady) {
      await tracingReady
    }

    // Setup and start OTLP exporter bridge
    this.otlpBridge = await setupOtlpExporter(this.metricsRegistry, metricsConfig.otlpExporter, this.applicationId)

    if (this.otlpBridge) {
      this.otlpBridge.start()
      this.logger.info(
        {
          endpoint: metricsConfig.otlpExporter.endpoint,
          interval: metricsConfig.otlpExporter.interval || 60000
        },
        'OTLP metrics exporter started'
      )
    }
  }

  async #invalidateHttpCache (opts = {}) {
    const itc = getITC()
    await itc.send('invalidateHttpCache', opts)
  }
}
