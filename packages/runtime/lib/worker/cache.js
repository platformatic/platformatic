import { ensureLoggableError } from '@platformatic/foundation'
import { WorkerCache } from '@platformatic/memoria'
import { RuntimeAbortedError, exitCodes } from '../errors.js'

export class RuntimeCache extends WorkerCache {
  #logger
  #initialized
  #stopping
  #reconnecting

  constructor (messaging, logger) {
    super({
      name: 'default',
      threadId: () => messaging.getThreadId('watt:cache'),
      reconnectAttempts: 10,
      reconnectInterval: 1000
    })
    this.#logger = logger
    this.#initialized = false
    this.#stopping = false
    this.#reconnecting = false
  }

  async initialize () {
    await this.connect()

    if (this.#initialized) {
      return
    }

    // Memoria accepts listeners only after the initial handshake succeeds.
    this.#initialized = true
    this.onDisconnect(() => {
      this.#reconnecting = true
    })
    this.onReconnect(() => {
      this.#reconnecting = false
    })
    this.onClose(error => {
      // Restart the application when its shared cache cannot recover.
      if (error && this.#reconnecting && !this.#stopping) {
        this.#logger.error({ err: ensureLoggableError(error) }, 'Cache reconnection failed')
        process.exit(exitCodes.PROCESS_UNHANDLED_ERROR)
      }
    })
  }

  beginShutdown () {
    this.#stopping = true
  }
}

export async function getCache (context) {
  if (context.cacheClosing) {
    throw new RuntimeAbortedError()
  }

  // Replace closed clients without reviving references already held by applications.
  if (!context.cache || context.cache.status === 'closed') {
    context.cache = new RuntimeCache(context.messaging, context.logger)
    if (context.cacheStopping) {
      context.cache.beginShutdown()
    }
  }

  const cache = context.cache
  if (cache.status === 'ready') {
    // Memoria shares concurrent handshakes and makes connect() a no-op once connected.
    try {
      await cache.initialize()
    } catch (error) {
      await cache.close().catch(error => process.emitWarning(error))
      throw error
    }
  }

  return cache
}
