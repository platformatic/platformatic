import { abstractLogger } from '@platformatic/foundation'
import { WorkerCache, createWorkerCache } from '@platformatic/memoria'
import { createServiceConfig } from '@platformatic/service'
import { deepStrictEqual, doesNotMatch, notStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { create } from '../lib/cache-capability.js'
import { exitCodes } from '../lib/errors.js'
import { RuntimeCache, getCache } from '../lib/worker/cache.js'
import { MessagingITC } from '../lib/worker/messaging.js'
import { createRuntime, createTemporaryDirectory } from './helpers.js'

async function setup (t, cache, restartOnError = 10) {
  const runtime = await createRuntime(join(import.meta.dirname, '../fixtures'), {
    applications: [{ id: 'main', path: './internal-messaging' }],
    watch: false,
    restartOnError,
    cache
  })
  t.after(() => runtime.close())

  // Observe the same topology broadcasts as an application worker.
  const messaging = new MessagingITC(`test-${randomUUID()}`, { messagingTimeout: 1000 }, abstractLogger)
  t.after(() => messaging.close())
  const threadId = () => messaging.getThreadId('watt:cache')

  async function send (command, options) {
    const response = await runtime.inject('main', {
      method: 'POST',
      url: `/cache/${command}`,
      headers: { 'content-type': 'application/json' },
      body: { options }
    })
    strictEqual(response.statusCode, 200, response.body)
    return JSON.parse(response.body)
  }

  async function connect () {
    const client = await createWorkerCache({ threadId, name: 'default', reconnectAttempts: 0 })
    t.after(() => client.close())
    return client
  }

  return { runtime, send, connect, threadId }
}

test('public cache lookups distinguish disabled caches from optional access', async t => {
  const { runtime, send } = await setup(t, false)
  await runtime.start()
  deepStrictEqual(await send('getCache'), { code: 'PLT_GLOBALS_CACHES_DISABLED' })
  deepStrictEqual(await send('getCache', { throwOnMissing: false }), {})
})

test('the native cache module is available with or without the Watt cache', async t => {
  for (const enabled of [false, true]) {
    const { runtime, send, connect } = await setup(t, enabled)
    await runtime.start()
    deepStrictEqual(await send('module', { shared: enabled }), {
      memory: 'function',
      worker: 'function',
      server: 'function',
      ...(enabled ? { shared: true } : {})
    })

    const manual = await send('manual')
    ok(manual.id)
    deepStrictEqual(manual, { id: manual.id, status: 'ready', value: 42 })
    deepStrictEqual(await send('manual'), manual)
    if (enabled) {
      const shared = await connect()
      strictEqual(await shared.get('key'), undefined)
      deepStrictEqual((await shared.listCaches()).map(cache => cache.name), ['default'])
    }

    const timeout = t.mock.fn()
    runtime.on('application:worker:stop:timeout', timeout)
    await runtime.close()
    strictEqual(timeout.mock.callCount(), 0)
  }
})

test('getCacheModule uses Watt resolution even when the application installs another Memoria', async t => {
  const directory = await createTemporaryDirectory(t, 'cache-module')

  // Give application imports an incompatible module without changing Watt's dependencies.
  const dependency = join(directory, 'node_modules/@platformatic/memoria')
  await mkdir(dependency, { recursive: true })
  await writeFile(join(dependency, 'package.json'), JSON.stringify({
    name: '@platformatic/memoria',
    type: 'module',
    exports: './index.js'
  }))
  await writeFile(join(dependency, 'index.js'), 'export const createMemoryCache = () => null\n')
  await writeFile(join(directory, 'package.json'), '{"type":"module"}')

  const globalsUrl = pathToFileURL(join(import.meta.dirname, '../../globals/lib/index.js')).href
  await writeFile(join(directory, 'index.js'), `
    import { getCache, getCacheModule } from ${JSON.stringify(globalsUrl)}
    import * as applicationModule from '@platformatic/memoria'

    export default async function (app) {
      app.get('/', async () => {
        const module = getCacheModule()
        const shared = await getCache()
        await using local = module.createMemoryCache()
        await local.set('key', 42)
        return {
          different: module !== applicationModule,
          shared: shared instanceof module.WorkerCache,
          value: (await local.get('key')).value
        }
      })
    }
  `)

  const runtime = await createRuntime(directory, {
    applications: [{ id: 'main', path: '.', config: createServiceConfig({ plugins: { paths: ['./index.js'] } }) }],
    watch: false,
    cache: true
  })
  t.after(() => runtime.close())
  await runtime.start()
  const response = await runtime.inject('main', { method: 'GET', url: '/' })
  strictEqual(response.statusCode, 200, response.body)
  deepStrictEqual(JSON.parse(response.body), { different: true, shared: true, value: 42 })
})

test('globals reuse the native client and release it after an explicit close', async t => {
  const { runtime, send, connect } = await setup(t, { maxEntries: 1 })
  await runtime.start()
  const shared = await connect()
  await shared.set('key', 42)
  const clients = await Promise.all(Array.from({ length: 5 }, () => send('getCache')))
  ok(clients[0].id)
  for (const client of clients) {
    deepStrictEqual(client, { id: clients[0].id, status: 'ready', value: 42 })
  }
  await rejects(shared.set('second', 2), { code: 'MEMORIA_FULL' })

  deepStrictEqual(await send('close'), {})
  const reopened = await send('getCache')
  notStrictEqual(reopened.id, clients[0].id)
  strictEqual(reopened.value, 42)

  const timeout = t.mock.fn()
  runtime.on('application:worker:stop:timeout', timeout)
  await runtime.close()
  strictEqual(timeout.mock.callCount(), 0)
})

test('client lookups share a handshake without registry messaging', async t => {
  const { runtime, threadId } = await setup(t, true)
  await runtime.start()
  const messaging = { getThreadId: t.mock.fn(threadId), send: t.mock.fn() }
  const context = { messaging, logger: abstractLogger, cache: null }
  t.after(() => context.cache?.close())

  const clients = await Promise.all(Array.from({ length: 5 }, () => getCache(context)))
  for (const client of clients) {
    strictEqual(client, clients[0])
  }
  ok(clients[0] instanceof RuntimeCache)
  ok(clients[0] instanceof WorkerCache)
  strictEqual(RuntimeCache.prototype.get, WorkerCache.prototype.get)
  strictEqual(RuntimeCache.prototype.connect, WorkerCache.prototype.connect)
  strictEqual(RuntimeCache.prototype.close, WorkerCache.prototype.close)
  strictEqual(await getCache(context), clients[0])
  await clients[0].set('key', 42)
  strictEqual((await clients[0].get('key')).value, 42)
  strictEqual(messaging.getThreadId.mock.callCount(), 1)
  strictEqual(messaging.send.mock.callCount(), 0)

  await clients[0].close()
  const reopened = await getCache(context)
  notStrictEqual(reopened, clients[0])
  strictEqual((await reopened.get('key')).value, 42)
  strictEqual(clients[0].status, 'closed')
  strictEqual(messaging.getThreadId.mock.callCount(), 2)

  context.cacheClosing = true
  context.cache.beginShutdown()
  await context.cache.close()
  await rejects(getCache(context), { code: 'PLT_RUNTIME_RUNTIME_ABORT' })
})

test('a failed shared handshake is cleaned up and the next lookup retries', async t => {
  const { runtime, threadId } = await setup(t, true)
  await runtime.start()
  let available = false
  const messaging = { getThreadId: t.mock.fn(() => available ? threadId() : undefined) }
  const context = { messaging, logger: abstractLogger, cache: null }
  t.after(() => context.cache?.close())

  const results = await Promise.allSettled(Array.from({ length: 5 }, () => getCache(context)))
  for (const result of results) {
    strictEqual(result.status, 'rejected')
    strictEqual(result.reason.code, 'MEMORIA_CONNECT_FAILED')
  }
  strictEqual(messaging.getThreadId.mock.callCount(), 1)
  const failed = context.cache
  strictEqual(failed.status, 'closed')

  available = true
  const client = await getCache(context)
  notStrictEqual(client, failed)
  strictEqual(client.status, 'ready')
  strictEqual(messaging.getThreadId.mock.callCount(), 2)
})

test('shutdown aborts a pending handshake without implicitly reopening the client', async () => {
  const target = Promise.withResolvers()
  const context = { messaging: { getThreadId: () => target.promise }, logger: abstractLogger, cache: null }
  const pending = rejects(getCache(context), { code: 'MEMORIA_CONNECT_FAILED' })
  const client = context.cache

  context.cacheStopping = true
  client.beginShutdown()
  context.cacheClosing = true
  await client.close()
  target.resolve(0)
  await pending
  strictEqual(client.status, 'closed')
  await rejects(getCache(context), { code: 'PLT_RUNTIME_RUNTIME_ABORT' })
})

test('namespaces share one server and invalidate dependencies across clients', async t => {
  const { runtime, connect } = await setup(t, true)
  await runtime.start()
  deepStrictEqual(runtime.getApplicationsIds(), ['main'])
  const shared = await connect()
  const other = await connect()
  const products = shared.namespace('products')
  const pages = other.namespace('pages')
  deepStrictEqual((await shared.listCaches()).map(cache => cache.name), ['default'])

  await products.set('grinder', { price: 4900 })
  await pages.set('grinder', '$49.00', { parentIds: [products.ref('grinder')] })
  strictEqual((await shared.namespace('pages').get('grinder')).value, '$49.00')
  strictEqual(await shared.get('grinder'), undefined)

  // Both replacement and deletion invalidate children in another namespace.
  await products.set('grinder', { price: 3900 })
  strictEqual(await pages.get('grinder'), undefined)
  await pages.set('grinder', '$39.00', { parentIds: [products.ref('grinder')] })
  await products.delete('grinder')
  strictEqual(await pages.get('grinder'), undefined)

  await runtime.close()
  await t.waitFor(() => strictEqual(shared.status, 'closed'))
})

function trackWorkers (t) {
  const workers = new Map()
  function remember (worker) {
    workers.set(worker.threadId, worker)
  }
  process.on('worker', remember)
  t.after(() => process.off('worker', remember))
  return workers
}

test('the application worker exits when cache reconnection is exhausted', { timeout: 30000 }, async t => {
  const workers = trackWorkers(t)
  const { runtime, send, threadId } = await setup(t, true, false)
  await runtime.start()
  ok((await send('getCache')).id)

  const application = (await runtime.getWorkers(true))['main:0'].raw
  const exited = once(application, 'exit')
  await workers.get(threadId()).terminate()
  deepStrictEqual(await exited, [exitCodes.PROCESS_UNHANDLED_ERROR])
})

test('cache recovery restores configuration and reconnects the existing client', async t => {
  const workers = trackWorkers(t)
  const { runtime, send, threadId, connect } = await setup(t, { maxEntries: 1 })
  await runtime.start()
  const original = threadId()
  const client = await send('getCache')
  ok(client.id)
  strictEqual(runtime.getSharedContext()['watt:cache'], undefined)

  const shared = await createWorkerCache({ name: 'default', threadId, reconnectInterval: 100, connectTimeout: 1000 })
  t.after(() => shared.close())
  await shared.set('old', 0)
  let reconnected = false
  shared.onReconnect(() => {
    reconnected = true
  })
  await workers.get(original).terminate()

  await t.waitFor(() => ok(reconnected), { timeout: 10000 })
  notStrictEqual(threadId(), original)
  await t.waitFor(async () => {
    deepStrictEqual(await send('getCache'), client)
  }, { timeout: 10000 })
  strictEqual(await shared.get('old'), undefined)
  const fallback = await connect()
  await fallback.set('first', 1)
  await rejects(fallback.set('second', 2), { code: 'MEMORIA_FULL' })
})

test('a project without the optional Valkey adapter gets installation instructions', async () => {
  // Resolve outside the workspace, where the adapter is installed for integration tests.
  const capability = create(tmpdir(), { cache: { adapter: 'redis' } }, { applicationId: 'watt:cache' })
  await rejects(capability._start(), {
    code: 'PLT_RUNTIME_MISSING_VALKEY_ADAPTER',
    message: /npm install @platformatic\/memoria-valkey/
  })
})

test('Valkey settings are checked before connecting without disclosing credentials', async t => {
  for (const options of [
    { url: 'redis://user:secret@localhost/bad' },
    { url: 'valkeys://user:secret%xx@localhost' },
    { url: 'http://localhost' },
    { url: 'valkey://localhost', connection: {} },
    { url: 'valkey://localhost', nodes: ['localhost'] }
  ]) {
    const { runtime } = await setup(t, { adapter: 'valkey', ...options }, false)
    await rejects(runtime.start(), error => {
      strictEqual(error.code, 'PLT_RUNTIME_INVALID_ARGUMENT')
      doesNotMatch(error.message, /secret/)
      return true
    })
    await runtime.close()
  }

  for (const options of [{ prefix: 'bad::prefix' }, { cluster: {} }, { connection: { keyPrefix: 'x' } }]) {
    const { runtime } = await setup(t, { adapter: 'redis', ...options }, false)
    await rejects(runtime.start(), { code: 'MEMORIA_INVALID_OPTIONS' })
    await runtime.close()
  }
})

const url = process.env.PLT_TESTS_VALKEY_URL
test('Valkey entries survive a runtime restart with the Redis alias', { skip: !url }, async t => {
  const prefix = randomUUID()
  const first = await setup(t, { adapter: 'valkey', url, prefix })
  await first.runtime.start()
  const writer = await first.connect()
  await writer.set('key', { id: 1 }, { ttl: 60000 })
  await first.runtime.close()

  const second = await setup(t, { adapter: 'redis', url, prefix })
  await second.runtime.start()
  const reader = await second.connect()
  deepStrictEqual((await reader.get('key')).value, { id: 1 })
  await reader.delete('key')
})
