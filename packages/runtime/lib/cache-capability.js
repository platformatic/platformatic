import { createMemoryCache, createWorkerServer } from '@platformatic/memoria'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { workerData } from 'node:worker_threads'
import { InvalidArgumentError, MissingValkeyAdapterError } from './errors.js'
import { InternalCapability } from './internal-capability.js'

class CacheCapability extends InternalCapability {
  #server

  constructor (root, config, context) {
    super(root, config, context)
    this.#server = null
  }

  #parseConnection (url) {
    const parsed = URL.parse(url)
    const db = parsed?.pathname.slice(1)
    if (
      !parsed?.hostname ||
      !['redis:', 'rediss:', 'valkey:', 'valkeys:'].includes(parsed.protocol) ||
      parsed.port === '0' ||
      parsed.search ||
      parsed.hash ||
      (db && (!/^\d+$/.test(db) || !Number.isSafeInteger(Number(db))))
    ) {
      throw new InvalidArgumentError('Invalid Valkey URL')
    }

    // Never include the URL or its credentials in an error sent back to an application.
    const connection = { host: parsed.hostname.replace(/^\[|\]$/g, '') }
    try {
      if (parsed.username) {
        connection.username = decodeURIComponent(parsed.username)
      }
      if (parsed.password) {
        connection.password = decodeURIComponent(parsed.password)
      }
    } catch {
      throw new InvalidArgumentError('Invalid Valkey credentials')
    }

    if (parsed.port) {
      connection.port = Number(parsed.port)
    }
    if (db) {
      connection.db = Number(db)
    }
    if (parsed.protocol === 'valkeys:' || parsed.protocol === 'rediss:') {
      connection.tls = {}
    }

    return connection
  }

  async #loadValkeyAdapter () {
    // Watt may be installed outside the project that provides the optional adapter.
    let path
    try {
      path = createRequire(import.meta.url).resolve('@platformatic/memoria-valkey', {
        paths: workerData?.dirname ? [workerData.dirname, this.root] : [this.root]
      })
    } catch (error) {
      if (error.code === 'MODULE_NOT_FOUND') {
        throw new MissingValkeyAdapterError()
      }
      throw error
    }

    // Preserve errors raised by the adapter or its own dependencies.
    return import(pathToFileURL(path))
  }

  async #createServer () {
    const { adapter = 'memory', url, ...settings } = this.config.cache
    let cache
    if (adapter === 'memory') {
      cache = createMemoryCache({ ...settings, name: 'default' })
    } else {
      if (url !== undefined) {
        if (settings.connection || settings.nodes) {
          throw new InvalidArgumentError('Valkey url cannot be combined with connection or nodes')
        }
        settings.connection = this.#parseConnection(url)
      }

      // Both adapter spellings use the same backend. Memoria validates the prefix and cluster options.
      const { createValkeyCache } = await this.#loadValkeyAdapter()
      settings.prefix ??= 'default'
      cache = await createValkeyCache(settings)
    }

    return createWorkerServer({ name: 'default', cache, closeCache: true })
  }

  async _start () {
    this.#server = await this.#createServer()
  }

  async _stop () {
    await this.#server?.close()
    this.#server = null
  }
}

export function create (root, config, context) {
  return new CacheCapability(root, config, context)
}
