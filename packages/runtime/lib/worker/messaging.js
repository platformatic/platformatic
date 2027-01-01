import { ensureLoggableError, executeWithTimeout, kTimeout } from '@platformatic/foundation'
import { getITC } from '@platformatic/globals'
import {
  errors,
  generateRequest,
  generateResponse,
  ITC,
  parseRequest,
  postMessage,
  startOutgoingMessagingSpan,
  startOutgoingMessagingSpanSync,
  traceIncomingMessagingHandler
} from '@platformatic/itc'
import { InvalidArgumentError, MessagingError } from '../errors.js'
import { pickByAffinity } from './affinity.js'
import { RoundRobinMap } from './round-robin-map.js'
import { kWorkersBroadcast } from './symbols.js'

const kPendingResponses = Symbol('plt.messaging.pendingResponses')
const kRequestTimeoutCode = 'PLT_ITC_REQUEST_TIMEOUT'

function serializeWorker ({ id, application, worker, thread }) {
  return { id, application, worker, thread }
}

function validateAffinity (affinity) {
  if (typeof affinity !== 'string' || affinity.length === 0) {
    throw new InvalidArgumentError('affinity')
  }
}

export class MessagingITC extends ITC {
  #id
  #timeout
  #listener
  #closeResolvers
  #broadcastChannel
  #notificationsChannels
  #workers
  #sources
  #workersListeners
  #logger
  #referenced = true
  #activeHandlers = 0

  constructor (id, runtimeConfig, logger) {
    super({
      throwOnMissingHandler: true,
      name: `${id}-messaging`
    })

    this.#id = id
    this.#timeout = runtimeConfig.messagingTimeout
    this.#workers = new RoundRobinMap()
    this.#sources = new Set()
    this.#workersListeners = new Set()

    // Start listening on the BroadcastChannel for the list of applications
    this.#broadcastChannel = new BroadcastChannel(kWorkersBroadcast)
    this.#broadcastChannel.onmessage = event => this.updateWorkers(event.data)

    this.#notificationsChannels = new Map()

    const notificationsChannel = new BroadcastChannel(`plt.messaging.notifications-${id}`)
    notificationsChannel.onmessage = this.#handleNotification.bind(this)
    this.#notificationsChannels.set(id, notificationsChannel)

    this.#logger = logger

    this.listen()
  }

  _setupListener (listener) {
    this.#listener = listener
  }

  unref () {
    this.#referenced = false
    this.#updateRefs()
    return this
  }

  ref () {
    this.#referenced = true
    this.#updateRefs()
    return this
  }

  #updateRefs () {
    // Outgoing ITC requests own their keep-alive timer; incoming handlers need a
    // reference until their response is ready, even if their work is remote I/O.
    this.#broadcastChannel[this.#referenced || this.#activeHandlers > 0 ? 'ref' : 'unref']()
    const method = this.#referenced ? 'ref' : 'unref'
    for (const channel of this.#notificationsChannels.values()) {
      channel[method]()
    }
    for (const channel of this.#sources) {
      channel[method]()
    }
    for (const worker of this.#workers.values()) {
      worker.channel?.[method]()
    }
  }

  // handle(message, handler, options) or handle(handlers, options)
  handle (message, handler, options) {
    if (typeof message === 'object') {
      for (const [name, fn] of Object.entries(message)) {
        super.handle(name, this.#wrapHandler(name, fn), handler)
      }
    } else {
      super.handle(message, this.#wrapHandler(message, handler), options)
    }
  }

  getWorkers (application) {
    if (application) {
      return this.#workers
        .getAll(application)
        .filter(worker => !worker.internal)
        .map(serializeWorker)
    }

    const workers = {}
    for (const id of this.#workers.getApplications()) {
      const visible = this.getWorkers(id)
      if (visible.length > 0) {
        workers[id] = visible
      }
    }

    return workers
  }

  getThreadId (application) {
    const worker = this.#workers.get(`${application}:0`)
    if (!worker) {
      throw new MessagingError(application, 'No workers available')
    }

    return worker.thread
  }

  getWorkerForAffinity (application, affinity) {
    validateAffinity(affinity)

    const worker = this._getWorkerByAffinity(application, affinity)
    return worker && !worker.internal ? serializeWorker(worker) : null
  }

  onWorkersChange (listener) {
    if (typeof listener !== 'function') {
      throw new InvalidArgumentError('listener')
    }

    this.#workersListeners.add(listener)
    return () => this.#workersListeners.delete(listener)
  }

  async send (application, name, message, options) {
    const telemetry = startOutgoingMessagingSpan('send', this.#id, application, name, {
      telemetryContext: options?.telemetryContext,
      telemetryMetadata: options?.telemetryMetadata
    })
    let error = null
    const { affinity, ...sendOptions } = options ?? {}

    try {
      if (affinity !== undefined) {
        validateAffinity(affinity)
      }

      // Get the worker for the affinity key or, by default, the next worker for the application
      const worker =
        affinity === undefined ? this._getNextWorker(application) : this._getWorkerByAffinity(application, affinity)

      if (!worker) {
        throw new MessagingError(application, 'No workers available')
      }

      if (!worker.channel) {
        // Use twice the value here as a fallback measure. The target handler in the main thread is forwarding
        // the request to the worker, using executeWithTimeout with the user set timeout value.
        const itc = getITC()
        const channel = await executeWithTimeout(
          itc.send('getWorkerMessagingChannel', {
            id: this.#id,
            application: worker.application,
            worker: worker.worker
          }),
          this.#timeout * 2
        )

        /* c8 ignore next 3 - Hard to test */
        if (channel === kTimeout) {
          throw new MessagingError(application, 'Timeout while waiting for a communication channel.')
        }

        // Concurrent first sends can open multiple ports. Only the retained port is drained at shutdown.
        if (worker.channel) {
          channel.close()
        } else {
          worker.channel = channel
          this._setupChannel(channel)
        }
      }

      // The caller's signal, if any, is passed through to the ITC together with the response timeout.
      const context = { ...sendOptions }
      context.channel = worker.channel
      context.application = worker.application
      context.trackResponse = true
      context.timeout = this.#timeout

      if (sendOptions.meta || telemetry?.meta) {
        context.meta = { ...sendOptions.meta, ...telemetry?.meta }
      }

      try {
        const send = () => super.send(name, message, context)
        return telemetry ? await telemetry.run(send) : await send()
      } catch (err) {
        // Compare the code rather than the class, in case two copies of @platformatic/itc are installed.
        if (err?.code === kRequestTimeoutCode) {
          throw new MessagingError(application, 'Timeout while waiting for a response.')
        }
        throw err
      }
    } catch (err) {
      error = err
      throw err
    } finally {
      telemetry?.end(error)
    }
  }

  notify (application, name, message, options) {
    const telemetry = startOutgoingMessagingSpanSync('notify', this.#id, application, name, {
      telemetryContext: options?.telemetryContext,
      telemetryMetadata: options?.telemetryMetadata
    })
    const metadata = options?.meta || telemetry?.meta ? { ...options?.meta, ...telemetry?.meta } : undefined
    const request = generateRequest(name, message, metadata)

    let error = null

    try {
      let channel = this.#notificationsChannels.get(application)
      if (!channel) {
        channel = new BroadcastChannel(`plt.messaging.notifications-${application}`)
        this.#notificationsChannels.set(application, channel)
        this.#updateRefs()
      }

      const post = () => postMessage(channel, request, undefined, options?.sanitize === false)
      if (telemetry) {
        telemetry.run(post)
      } else {
        post()
      }
    } catch (err) {
      error = err
      throw err
    } finally {
      telemetry?.end(error)
    }
  }

  async addSource (channel) {
    this.#sources.add(channel)
    this._setupChannel(channel)
  }

  _getNextWorker (application) {
    return this.#workers.next(application)
  }

  _getWorkerByAffinity (application, affinity) {
    return pickByAffinity(this.#workers.getAll(application), affinity)
  }

  _send (request, context) {
    const { channel, transferList } = context

    if (context.trackResponse) {
      const application = context.application
      channel[kPendingResponses].set(request.reqId, { application, request })
    }

    // The responses queued for the channel go first, to keep the order of the messages.
    this._flushResponses(channel)
    postMessage(channel, request, transferList, context.sanitize === false)
  }

  // Under load, the responses posted on a channel in the same event loop turn are posted together, as one message.
  _sendResponse (response, context, skipSanitize) {
    this._queueResponse(context.channel, response, context.transferList, skipSanitize)
  }

  _onRequestSettled (reqId, context) {
    if (context.trackResponse) {
      context.channel[kPendingResponses].delete(reqId)
    }
  }

  _createClosePromise () {
    const { promise, resolve, reject } = Promise.withResolvers()
    this.#closeResolvers = { resolve, reject }
    return promise
  }

  _close () {
    this.#closeResolvers.resolve()
    this.#broadcastChannel.close()

    for (const channel of this.#notificationsChannels.values()) {
      channel.close()
    }

    for (const source of this.#sources) {
      source.close()
    }

    for (const worker of this.#workers.values()) {
      worker.channel?.close()
    }

    this.#sources.clear()
    this.#workersListeners.clear()
  }

  _setupChannel (channel) {
    if (channel[kPendingResponses]) {
      return
    }

    channel[kPendingResponses] = new Map()

    // Setup the message for processing
    channel.on('message', event => {
      this.#listener(event, { channel, message: event })
    })

    channel.on('close', () => {
      this.#sources.delete(channel)
      this.#handlePendingResponse(channel)
    })
    this.#updateRefs()
  }

  updateWorkers (routes, notify = true) {
    // Gather all existing channels by thread, it will make them reusable
    const existingChannels = new Map()
    for (const source of this.#workers.values()) {
      existingChannels.set(source.thread, source.channel)
    }

    // Create a brand new map
    this.#workers = new RoundRobinMap()

    for (const [application, workers] of routes) {
      const count = workers.length

      for (let i = 0; i < count; i++) {
        const worker = workers[i]
        const channel = existingChannels.get(worker.thread)

        // Note i is not the worker index as in runtime, but the index in the list of current alive workers for the application
        this.#workers.set(`${application}:${i}`, { ...worker, channel })
      }
    }

    if (notify && this.#workersListeners.size > 0) {
      const workers = this.getWorkers()

      for (const listener of this.#workersListeners) {
        try {
          listener(workers)
        } catch (err) {
          this.#logger.error({ err: ensureLoggableError(err) }, 'A workers change listener failed.')
        }
      }
    }
  }

  async #handleNotification (messageEvent) {
    let request
    try {
      request = parseRequest(messageEvent.data)
    } catch (err) {
      this.#logger.error({ err: ensureLoggableError(err) }, 'Failed to parse the notification message.')
      return
    }

    try {
      const handler = this.getHandler(request.name)
      if (!handler) {
        throw new errors.HandlerNotFoundError(request.name)
      }

      await handler(request.data, { application: this.#id, message: request, notification: true })
    } catch (error) {
      this.#logger.error({ error }, `"Handler for the "${request.name}" message failed.`)
    }
  }

  #wrapHandler (messageName, handler) {
    return async (data, context) => {
      this.#activeHandlers++
      this.#updateRefs()
      try {
        return await traceIncomingMessagingHandler(this.#id, messageName, handler, data, context)
      } finally {
        this.#activeHandlers--
        this.#updateRefs()
      }
    }
  }

  #handlePendingResponse (channel) {
    for (const { application, request } of channel[kPendingResponses].values()) {
      this._emitResponse(
        generateResponse(
          request,
          new MessagingError(application, 'The communication channel was closed before receiving a response.'),
          null
        )
      )
    }

    channel[kPendingResponses].clear()
  }
}
