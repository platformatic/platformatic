import { ensureError, ensureLoggableError } from '@platformatic/foundation'
import { createWorkerCache } from '@platformatic/memoria'
import { ApplicationShutdownError, CacheNotFoundError, RuntimeAbortedError, exitCodes } from '../errors.js'

export class CacheClients {
  #messaging
  #logger
  #clients
  #stopping
  #closing

  constructor (messaging, logger) {
    this.#messaging = messaging
    this.#logger = logger
    this.#clients = new Map()
    this.#stopping = false
    this.#closing = false
  }

  async #send (command, name, options) {
    if (this.#closing) {
      throw new RuntimeAbortedError()
    }

    try {
      return await this.#messaging.send('watt:cache', command, { name, options })
    } catch (error) {
      if (!error.handlerError) {
        throw error
      }

      const cause = ensureError(error.handlerError)
      cause.code ??= error.handlerErrorCode
      throw cause
    }
  }

  #connect (name) {
    if (this.#closing) {
      throw new RuntimeAbortedError()
    }

    // Share the handshake across simultaneous lookups and creations.
    let entry = this.#clients.get(name)
    if (!entry) {
      entry = { client: null, pending: null }
      entry.pending = this.#open(name, entry).catch(error => {
        this.#clients.delete(name)
        throw error
      })
      this.#clients.set(name, entry)
    }
    return entry.pending
  }

  async #open (name, entry) {
    let reconnecting = false
    const client = await createWorkerCache({
      name,
      threadId: async () => {
        // A deleted server cannot answer a handshake. Retry by name in case it is recreated.
        if (reconnecting && await this.#send('has', name) === false) {
          throw new CacheNotFoundError(name)
        }
        return this.#messaging.getThreadId('watt:cache')
      },
      reconnectAttempts: 10,
      reconnectInterval: 1000
    })

    entry.client = client
    client.onDisconnect(() => {
      reconnecting = true
      entry.client = null
    })
    client.onReconnect(() => {
      reconnecting = false
      entry.client = client
    })
    client.onClose(error => {
      this.#clients.delete(name)

      // Memoria wraps the last resolver failure in MEMORIA_CONNECT_FAILED.
      if (error && reconnecting && !this.#stopping && !(error.cause instanceof CacheNotFoundError)) {
        this.#logger.error({ err: ensureLoggableError(error), cache: name }, 'Cache reconnection failed')
        process.exit(exitCodes.PROCESS_UNHANDLED_ERROR)
      }
    })
    return client
  }

  async get (name, { create = false, throwOnMissing = true, ...options } = {}) {
    const client = this.#clients.get(name)?.client
    if (!this.#closing && client?.status === 'ready') {
      return client
    }

    // Resolve or create atomically in the cache worker, even if a local client is reconnecting.
    if (create) {
      await this.#send('getOrCreate', name, options)
    } else if (!await this.#send('has', name)) {
      if (!throwOnMissing) {
        return
      }
      throw new CacheNotFoundError(name)
    }
    return this.#connect(name)
  }

  list () {
    return this.#send('list')
  }

  async create (name, options) {
    await this.#send('create', name, options)
    return this.#connect(name)
  }

  async delete (name) {
    const entry = this.#clients.get(name)
    await this.#send('delete', name)

    // The delete acknowledgement can arrive before the MessagePort closes.
    if (entry) {
      entry.client = null
    }
  }

  // Shutdown hooks can still use the cache, but must not trigger a worker restart.
  beginShutdown () {
    this.#stopping = true
  }

  async close () {
    this.beginShutdown()
    this.#closing = true
    const clients = await Promise.allSettled([...this.#clients.values()].map(entry => entry.pending))
    const ready = clients.filter(client => client.status === 'fulfilled')
    const results = await Promise.allSettled(ready.map(client => client.value.close()))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) {
      throw new ApplicationShutdownError(errors)
    }
  }
}
