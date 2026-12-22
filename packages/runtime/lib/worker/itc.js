import { servingState } from '@platformatic/basic'
import {
  ensureError,
  ensureLoggableError,
  executeInParallel,
  executeWithTimeout,
  kTimeout
} from '@platformatic/foundation'
import { consumeCloseCallbacks, getEvents, getLogger, getMessaging, updateGlobals } from '@platformatic/globals'
import { ITC, initializeITCTelemetry } from '@platformatic/itc'
import { Unpromise } from '@watchable/unpromise'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { Duplex } from 'node:stream'
import { parentPort, workerData } from 'node:worker_threads'
import { createServer } from 'undici-thread-interceptor'
import {
  ApplicationExitedError,
  ApplicationShutdownError,
  FailedToPerformCustomHealthCheckError,
  FailedToPerformCustomReadinessCheckError,
  FailedToRetrieveGraphQLSchemaError,
  FailedToRetrieveHealthError,
  FailedToRetrieveMetaError,
  FailedToRetrieveMetricsError,
  FailedToRetrieveOpenAPISchemaError,
  RuntimeAbortedError,
  WorkerExitedError,
  exitCodes
} from '../errors.js'
import { updateUndiciInterceptors } from './interceptors.js'
import { MessagingITC } from './messaging.js'
import { kApplicationId, kITC, kId, kWorkerExitCode, kWorkerId } from './symbols.js'

function startSubprocessRepl (port, childManager, clientWs, controller) {
  // Start the REPL in the child process
  childManager.send(clientWs, 'startRepl').catch(err => {
    port.postMessage({ type: 'output', data: `Error starting REPL: ${err.message}\n` })
    port.postMessage({ type: 'exit' })
    port.close()
  })

  // Listen for repl:output notifications from the child process
  function handleReplOutput ({ data }) {
    port.postMessage({ type: 'output', data })
  }

  // Listen for repl:exit notifications from the child process
  function handleReplExit () {
    cleanup()
    port.postMessage({ type: 'exit' })
    port.close()
  }

  function cleanup () {
    childManager.removeListener('repl:output', handleReplOutput)
    childManager.removeListener('repl:exit', handleReplExit)
  }

  childManager.on('repl:output', handleReplOutput)
  childManager.on('repl:exit', handleReplExit)

  // Forward input from MessagePort to child process
  port.on('message', message => {
    if (message.type === 'input') {
      childManager.send(clientWs, 'replInput', { data: message.data }).catch(() => {
        // Ignore errors if the child process has exited
      })
    } else if (message.type === 'close') {
      childManager.send(clientWs, 'replClose').catch(() => {
        // Ignore errors if the child process has exited
      })
      cleanup()
    }
  })

  port.on('close', () => {
    childManager.send(clientWs, 'replClose').catch(() => {
      // Ignore errors if the child process has exited
    })
    cleanup()
  })

  return { started: true }
}

async function safeHandleInITC (worker, fn) {
  try {
    // Make sure to catch when the worker exits, otherwise we're stuck forever
    const ac = new AbortController()
    // A worker which already exited will not emit the exit event again
    let exitCode = worker[kWorkerExitCode]
    let response

    if (typeof exitCode !== 'number') {
      response = await Unpromise.race([
        fn(),
        once(worker, 'exit', { signal: ac.signal }).then(([code]) => {
          exitCode = code
        })
      ])
    }

    if (typeof exitCode === 'number') {
      if (typeof worker[kWorkerId] !== 'undefined' && exitCode !== exitCodes.PROCESS_UNHANDLED_ERROR) {
        throw new WorkerExitedError(worker[kWorkerId], worker[kApplicationId], exitCode)
      } else {
        throw new ApplicationExitedError(worker[kId], exitCode)
      }
    } else {
      ac.abort()
    }

    return response
  } catch (error) {
    if (!error.handlerError) {
      throw error
    }

    const handlerError = ensureError(error.handlerError)
    if (error.handlerErrorCode && !handlerError.code) {
      handlerError.code = error.handlerErrorCode
    }

    throw handlerError
  }
}

async function closeResource (close, errors) {
  try {
    await close()
  } catch (error) {
    errors.push(error)
  }
}

async function stopApplication (context, force, dependents, shutdownTimeout) {
  const { controller, dispatcher, itc, messaging } = context
  const errors = []
  let controllerError

  if (force || controller.getStatus().startsWith('start')) {
    try {
      getEvents().emit('stop')
    } catch (error) {
      errors.push(error)
    }

    try {
      await controller.stop(force, dependents, shutdownTimeout)
    } catch (error) {
      controllerError = error
      errors.push(error)
    }
  }

  errors.push(...(await runShutdownCallbacks()))

  // Shutdown callbacks may use the cache, but later lookups must not reopen it.
  context.cacheClosing = true
  if (context.cache) {
    await closeResource(() => context.cache.close(), errors)
  }

  // Keep communication usable while signal handlers drain. Only idle channels
  // are unreferenced; pending mesh and messaging operations keep the worker alive.
  const drained = once(process, 'beforeExit')
  dispatcher.interceptor.unref()
  dispatcher.server?.unref()
  messaging.unref()
  itc.port.unref()
  await drained
  itc.port.ref()
  await closeResource(() => closeApplicationChannels(dispatcher, messaging), errors)

  if (errors.length > 0) {
    if (errors.length === 1 && errors[0] === controllerError && controllerError?.code) {
      throw controllerError
    }
    throw new ApplicationShutdownError(errors)
  }
}

async function stopController (context, force, dependents, shutdownTimeout, stopProcessed) {
  context.cacheStopping = true
  context.cache?.beginShutdown()

  try {
    if (context.controller.getStatus() === 'starting') {
      // The start handler reports its own error and shares cleanup with us.
      await context.controllerStartPromise.catch(() => {})
    }
    if (!context.applicationStopPromise) {
      const { promise, resolve, reject } = Promise.withResolvers()
      context.applicationStopPromise = promise
      stopApplication(context, force, dependents, shutdownTimeout).then(resolve, reject)
    }
    await context.applicationStopPromise
  } finally {
    // The acknowledgement only gates transport closure. Application work has already
    // drained before the response, including work scheduled by SIGINT after failed startup.
    stopProcessed.then(() => {
      context.internalClosePromise ??= closeITC(context.itc)
      context.internalClosePromise.catch(err => {
        context.logger.error({ err: ensureLoggableError(err) }, 'Failed to close the worker ITC after stop.')
      })
    })
  }
}

async function runShutdownCallbacks () {
  const errors = []
  const callbacks = consumeCloseCallbacks().reverse()

  for (const callback of callbacks) {
    try {
      await callback()
    } catch (error) {
      errors.push(error)
    }
  }

  const signalListeners = process.listeners('SIGINT')
  for (const listener of signalListeners) {
    process.removeListener('SIGINT', listener)
  }

  for (const listener of signalListeners) {
    try {
      // Like a signal emission, ignore return values without consuming rejected promises.
      listener.call(process, 'SIGINT')
    } catch (error) {
      errors.push(error)
    }
  }

  return errors
}

export async function closeApplicationChannels (dispatcher, messaging) {
  const errors = []

  await closeResource(() => dispatcher.interceptor.close(), errors)
  await closeResource(() => dispatcher.server?.close(), errors)
  await closeResource(() => messaging.close(), errors)

  if (errors.length > 0) {
    throw new ApplicationShutdownError(errors)
  }
}

export async function closeITC (itc) {
  const errors = []
  // ITC closes the transport after all active handlers have sent their responses.
  await closeResource(() => itc.close(), errors)

  try {
    const events = getEvents()
    events.emit('exit')
  } catch (error) {
    errors.push(error)
  }

  if (errors.length > 0) {
    throw new ApplicationShutdownError(errors)
  }
}

export async function sendViaITC (worker, name, message, transferList) {
  return safeHandleInITC(worker, () => worker[kITC].send(name, message, { transferList }))
}

export async function sendMultipleViaITC (
  idsAndWorkerPairs,
  name,
  message,
  transferList,
  concurrency,
  timeout = 5000,
  timeoutFallbackValue = kTimeout
) {
  const results = await executeInParallel(
    async (id, worker) => {
      return [
        id,
        await executeWithTimeout(sendViaITC(worker, name, message, transferList), timeout, timeoutFallbackValue)
      ]
    },
    idsAndWorkerPairs,
    concurrency
  )

  return Object.fromEntries(results)
}

export async function waitEventFromITC (worker, event) {
  return safeHandleInITC(worker, () => once(worker[kITC], event))
}

export async function setupITC (controller, application, dispatcher, sharedContext) {
  if (!workerData.internal) {
    await initializeITCTelemetry()
  }

  const logger = getLogger()
  const messaging = new MessagingITC(controller.applicationConfig.id, workerData.config, logger)
  if (!workerData.internal) {
    // Expose Watt's resolved module even when its shared cache is disabled.
    const cacheModule = await import('@platformatic/memoria')
    updateGlobals({ cacheModule })
  }

  updateGlobals({
    messaging: {
      handle: messaging.handle.bind(messaging),
      send: messaging.send.bind(messaging),
      notify: messaging.notify.bind(messaging),
      getWorkers: messaging.getWorkers.bind(messaging),
      getWorkerForAffinity: messaging.getWorkerForAffinity.bind(messaging),
      onWorkersChange: messaging.onWorkersChange.bind(messaging)
    }
  })

  // ITC handlers run concurrently, so later start/stop requests must wait for
  // the actual in-flight start operation rather than a controller event.
  const context = {
    cache: null,
    cacheClosing: false,
    cacheStopping: false,
    controller,
    dispatcher,
    itc: null,
    messaging,
    logger,
    controllerStartPromise: null,
    controllerStopPromise: null,
    abortStart: false,
    applicationStopPromise: null,
    internalClosePromise: null
  }

  if (!workerData.internal && workerData.config.cache) {
    const { getCache } = await import('./cache.js')
    updateGlobals({ getCache: () => getCache(context) })
  }

  const itc = new ITC({
    name: controller.applicationConfig.id + '-worker',
    port: parentPort,
    handlers: {
      async start (routes) {
        const status = controller.getStatus()

        if (status === 'starting') {
          await context.controllerStartPromise
        } else {
          if (routes) {
            messaging.updateWorkers(routes, false)
          }

          // This gives a chance to a capability to perform custom logic
          const events = getEvents()
          events.emit('start')

          try {
            context.controllerStartPromise = controller.start()
            await context.controllerStartPromise
            if (context.abortStart) {
              throw new RuntimeAbortedError()
            }
          } catch (e) {
            const startProcessed = once(itc, 'application:worker:start:processed')
            try {
              await stopController(context, true, [], undefined, startProcessed)
            } catch (error) {
              logger.error(
                { err: ensureLoggableError(error) },
                'Errors occurred while cleaning up a failed application start.'
              )
            }

            // Errors are structured cloned when sent to the runtime, which drops all their custom properties (like the
            // port and the address of listen errors): send a plain object instead so that the runtime can inspect them.
            // eslint-disable-next-line no-throw-literal
            throw { name: e.name, ...ensureLoggableError(e) }
          }
        }

        // Internal workers use the dispatcher but do not expose an HTTP server.
        if (workerData.internal) {
          return { scheduledTasks: [] }
        }

        const dispatchTarget = await controller.capability.getDispatchTarget()
        if (dispatchTarget == null) {
          await new Promise(() => {})
        }

        const serverTarget = dispatcher.serverHooks?.run
          ? wrapDispatchTarget(dispatchTarget, dispatcher.serverHooks.run)
          : dispatchTarget

        dispatcher.server = createServer({
          meshId: workerData.meshId,
          serverId: workerData.worker.id,
          domain: `${application.id}.plt.local`,
          server: serverTarget,
          bootstrapTimeout: workerData.config.applicationTimeout,
          metadata: {
            applicationId: application.id,
            workerId: workerData.worker.id
          },
          ...dispatcher.serverHooks
        })
        await dispatcher.server.ready

        const scheduledTasks =
          typeof controller.capability.getScheduledTasks === 'function'
            ? await controller.capability.getScheduledTasks()
            : []

        return {
          url: controller.getUrl(),
          scheduledTasks
        }
      },

      async stop ({ force, dependents, shutdownTimeout }) {
        if (context.controllerStopPromise) {
          return context.controllerStopPromise
        }
        context.abortStart = !!force

        const stopProcessed = once(itc, 'application:worker:stop:processed')

        context.controllerStopPromise = stopController(
          context,
          force,
          dependents,
          shutdownTimeout,
          stopProcessed
        )

        return context.controllerStopPromise
      },

      async getDependencies () {
        return controller.capability.getDependencies?.() ?? []
      },

      async build () {
        return controller.capability.build()
      },

      async removeFromMesh () {
        await dispatcher.server?.close()
        dispatcher.server = null
      },

      inject (injectParams) {
        return controller.capability.inject(injectParams)
      },

      async updateUndiciInterceptors (undiciConfig) {
        await updateUndiciInterceptors(undiciConfig)
      },

      async updateMetricsConfig (metricsConfig) {
        if (controller && typeof controller.updateMetricsConfig === 'function') {
          await controller.updateMetricsConfig(metricsConfig)
        }
        return { success: true }
      },

      async updateWorkersCount (data) {
        const { workers } = data
        workerData.applicationConfig.workers = workers
        workerData.worker.count = workers
      },

      getStatus () {
        return controller.getStatus()
      },

      getApplicationInfo () {
        return controller.capability.getInfo()
      },

      // How this worker serves, which only the worker can answer: for a worker-classified
      // capability it depends on what the application's factory returned in this worker.
      getServingState () {
        return controller.capability?.getServingState?.() ?? servingState.inactive
      },

      async getApplicationConfig () {
        const current = await controller.capability.getConfig()
        // Remove all undefined keys from the config
        return JSON.parse(JSON.stringify(current))
      },

      async getApplicationEnv () {
        // Remove all undefined keys from the config
        return JSON.parse(JSON.stringify({ ...process.env, ...(await controller.capability.getEnv()) }))
      },

      async getApplicationOpenAPISchema () {
        try {
          return await controller.capability.getOpenapiSchema()
        } catch (err) {
          throw new FailedToRetrieveOpenAPISchemaError(application.id, err.message)
        }
      },

      async getApplicationGraphQLSchema () {
        try {
          return await controller.capability.getGraphqlSchema()
        } catch (err) {
          throw new FailedToRetrieveGraphQLSchemaError(application.id, err.message)
        }
      },

      async getApplicationScheduledTasks () {
        if (typeof controller.capability.getScheduledTasks !== 'function') {
          return []
        }

        return controller.capability.getScheduledTasks()
      },

      async runApplicationScheduledTasks ({ scheduleId, scheduledTime }) {
        if (typeof controller.capability.runScheduledTasks !== 'function') {
          throw new Error(`Application "${application.id}" does not support scheduled task execution`)
        }

        return controller.capability.runScheduledTasks(scheduleId, scheduledTime)
      },

      async getApplicationMeta () {
        try {
          return await controller.capability.getMeta()
        } catch (err) {
          throw new FailedToRetrieveMetaError(application.id, err.message)
        }
      },

      async getMetrics (format) {
        try {
          return await controller.getMetrics({ format })
        } catch (err) {
          throw new FailedToRetrieveMetricsError(application.id, err.message)
        }
      },

      async getHealth () {
        // Check if running in subprocess mode - forward through ChildManager
        const childManager = controller.capability?.getChildManager?.()
        const clientWs = controller.capability?.clientWs

        if (childManager && clientWs) {
          try {
            return await childManager.send(clientWs, 'getHealth')
          } catch (err) {
            throw new FailedToRetrieveHealthError(application.id, err.message)
          }
        }

        // Existing thread implementation
        try {
          return await controller.getHealth()
        } catch (err) {
          throw new FailedToRetrieveHealthError(application.id, err.message)
        }
      },

      async getCustomHealthCheck () {
        try {
          return await controller.capability.getCustomHealthCheck()
        } catch (err) {
          throw new FailedToPerformCustomHealthCheckError(application.id, err.message)
        }
      },

      async getCustomReadinessCheck () {
        try {
          return await controller.capability.getCustomReadinessCheck()
        } catch (err) {
          throw new FailedToPerformCustomReadinessCheckError(application.id, err.message)
        }
      },

      setSharedContext (context) {
        sharedContext._set(context)
      },

      saveMessagingChannel (channel) {
        messaging.addSource(channel)
      },

      takeHeapSnapshot (port) {
        const { Session } = createRequire(import.meta.url)('node:inspector')
        const session = new Session()
        session.connect()

        session.on('HeapProfiler.addHeapSnapshotChunk', m => {
          port.postMessage({ type: 'chunk', chunk: m.params.chunk })
        })

        session.post('HeapProfiler.takeHeapSnapshot', null, err => {
          session.disconnect()
          if (err) {
            port.postMessage({ type: 'error', message: err.message })
          } else {
            port.postMessage({ type: 'end' })
          }
          port.close()
        })

        return { started: true }
      },

      startRepl (port) {
        // Check if running in subprocess mode - forward through ChildManager
        const childManager = controller.capability?.getChildManager?.()
        const clientWs = controller.capability?.clientWs

        if (childManager && clientWs) {
          return startSubprocessRepl(port, childManager, clientWs, controller)
        }

        // We are loading the repl module dynamically here to avoid loading it
        // when not needed (since it pulls in domain, which is quite expensive
        // as it monkey patches EventEmitter).
        // We must use local require() instead of import
        // because dynamic import() is async and the
        // startRepl handler is sync.
        const repl = createRequire(import.meta.url)('node:repl')

        // Create a duplex stream that wraps the MessagePort
        const replStream = new Duplex({
          read () {},
          write (chunk, _, callback) {
            port.postMessage({ type: 'output', data: chunk.toString() })
            callback()
          }
        })

        port.on('message', message => {
          if (message.type === 'input') {
            replStream.push(message.data)
          } else if (message.type === 'close') {
            replStream.push(null)
          }
        })

        port.on('close', () => {
          replStream.push(null)
        })

        // Start the REPL with the stream
        const replServer = repl.start({
          prompt: `${controller.applicationConfig.id}> `,
          input: replStream,
          output: replStream,
          terminal: false,
          useColors: true,
          ignoreUndefined: true,
          preview: false
        })

        // Expose useful context
        // For service-based capabilities, expose the Fastify app
        replServer.context.app = controller.capability?.getApplication?.()
        replServer.context.capability = controller.capability
        replServer.context.platformatic = {
          capability: controller.capability,
          config: controller.config,
          events: getEvents(),
          itc,
          logger: getLogger(),
          messaging: getMessaging()
        }
        replServer.context.config = controller.applicationConfig
        replServer.context.logger = getLogger()

        replServer.on('exit', () => {
          port.postMessage({ type: 'exit' })
          port.close()
        })

        return { started: true }
      }
    }
  })

  controller.on('changed', () => {
    itc.notify('changed')
  })

  context.itc = itc

  itc.listen()
  return itc
}

function wrapDispatchTarget (target, run) {
  if (typeof target.inject === 'function') {
    return {
      inject: (req, callback) => run(req, () => target.inject(req, callback)),
      server: target.server,
      emit: target.emit?.bind(target),
      listenerCount: target.listenerCount?.bind(target)
    }
  }

  if (typeof target.emit === 'function') {
    return target
  }

  return target
}
