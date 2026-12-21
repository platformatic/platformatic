import { createCapabilityValidator } from '@platformatic/foundation/loader'
import { getMessaging, getSharedContext } from '@platformatic/globals'
import { createMemoryCache, createWorkerServer } from '@platformatic/memoria'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { workerData } from 'node:worker_threads'
import {
  ApplicationShutdownError,
  CacheNotFoundError,
  DuplicateCacheError,
  InvalidArgumentError,
  MissingValkeyAdapterError,
  ReservedCacheNameError,
  RuntimeAbortedError
} from './errors.js'
import { InternalCapability } from './internal-capability.js'
import { schema } from './schema.js'

const validateCache = createCapabilityValidator(schema.properties.cache)

function validateDefinition (name, options) {
  if (name === 'default') {
    throw new ReservedCacheNameError()
  }
  if (typeof name !== 'string' || !name || typeof options !== 'object' || !validateCache(options)) {
    throw new InvalidArgumentError('Invalid cache definition')
  }
}

class CacheCapability extends InternalCapability {
  #servers
  #sharedContext
  #queue
  #draining

  constructor (root, config, context) {
    super(root, config, context)
    this.#servers = new Map()
    this.#sharedContext = getSharedContext()
    this.#queue = []
    this.#draining = null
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

  async #createServer (name, options) {
    const { adapter = 'memory', url, ...settings } = options
    let cache
    if (adapter === 'memory') {
      cache = createMemoryCache({ ...settings, name })
    } else {
      if (url !== undefined) {
        if (settings.connection || settings.nodes) {
          throw new InvalidArgumentError('Valkey url cannot be combined with connection or nodes')
        }
        settings.connection = this.#parseConnection(url)
      }

      // Both adapter spellings use the same backend. Memoria validates the prefix and cluster options.
      const { createValkeyCache } = await this.#loadValkeyAdapter()
      settings.prefix ??= name
      cache = await createValkeyCache(settings)
    }

    return createWorkerServer({ name, cache, closeCache: true })
  }

  async _start () {
    const { [this.applicationId]: saved = {} } = await this.#sharedContext.get()
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new InvalidArgumentError('Invalid saved cache definitions')
    }

    try {
      // Only dynamically created caches need to be restored from shared context.
      this.#servers.set('default', { server: await this.#createServer('default', this.config.cache) })

      for (const [name, options] of Object.entries(saved)) {
        validateDefinition(name, options)
        const server = await this.#createServer(name, options)
        this.#servers.set(name, { server, definition: options })
      }
    } catch (error) {
      await this._stop()
      throw error
    }

    getMessaging().handle({
      list: () => [...this.#servers.keys()],
      has: ({ name }) => this.#servers.has(name),
      create: data => this.#enqueue(() => this.#create(data, false)),
      getOrCreate: data => this.#enqueue(() => this.#create(data, true)),
      delete: ({ name }) => this.#enqueue(() => this.#delete(name))
    })
  }

  // Serialize mutations across asynchronous backend setup and shared context updates.
  #enqueue (operation) {
    if (this.closing) {
      throw new RuntimeAbortedError()
    }

    const { promise, resolve, reject } = Promise.withResolvers()
    this.#queue.push({ operation, resolve, reject })
    if (this.#queue.length === 1) {
      this.#draining = this.#drain()
    }

    return promise
  }

  async #drain () {
    // Keep the active operation at the head so new requests cannot start a second drain.
    while (this.#queue.length > 0) {
      const { operation, resolve, reject } = this.#queue[0]
      try {
        resolve(await operation())
      } catch (error) {
        reject(error)
      } finally {
        this.#queue.shift()
      }
    }
  }

  async #create ({ name, options = {} }, reuse) {
    if (reuse && this.#servers.has(name)) {
      return
    }

    validateDefinition(name, options)
    if (this.#servers.has(name)) {
      throw new DuplicateCacheError(name)
    }

    const server = await this.#createServer(name, options)
    try {
      const definitions = this.#definitions()
      await this.#sharedContext.update({ [this.applicationId]: { ...definitions, [name]: options } })
      this.#servers.set(name, { server, definition: options })
    } catch (error) {
      await server.close()
      throw error
    }
  }

  #definitions () {
    const definitions = Object.fromEntries([...this.#servers].map(([name, entry]) => [name, entry.definition]))
    delete definitions.default
    return definitions
  }

  async #delete (name) {
    if (name === 'default') {
      throw new ReservedCacheNameError()
    }

    const entry = this.#servers.get(name)
    if (!entry) {
      throw new CacheNotFoundError(name)
    }

    const definitions = this.#definitions()
    delete definitions[name]
    await this.#sharedContext.update({ [this.applicationId]: definitions })
    this.#servers.delete(name)
    await entry.server.close()
  }

  async _stop () {
    await this.#draining
    const results = await Promise.allSettled([...this.#servers.values()].map(({ server }) => server.close()))
    this.#servers.clear()

    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) {
      throw new ApplicationShutdownError(errors)
    }
  }
}

export function create (root, config, context) {
  return new CacheCapability(root, config, context)
}
