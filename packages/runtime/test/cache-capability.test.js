import { abstractLogger } from '@platformatic/foundation'
import { getGlobal, removeGlobals, updateGlobals } from '@platformatic/globals'
import { createWorkerCache } from '@platformatic/memoria'
import { deepStrictEqual, doesNotMatch, notStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { create } from '../lib/cache-capability.js'
import { exitCodes } from '../lib/errors.js'
import { CacheClients } from '../lib/worker/caches.js'
import { MessagingITC } from '../lib/worker/messaging.js'
import { createRuntime } from './helpers.js'

async function setup (t, caches, restartOnError = 10) {
  const runtime = await createRuntime(join(import.meta.dirname, '../fixtures'), {
    applications: [{ id: 'main', path: './internal-messaging' }],
    watch: false,
    restartOnError,
    caches
  })
  t.after(() => runtime.close())

  // Observe the same topology broadcasts as an application worker.
  const messaging = new MessagingITC(`test-${randomUUID()}`, { messagingTimeout: 1000 }, abstractLogger)
  t.after(() => messaging.close())
  const threadId = () => messaging.getThreadId('watt:cache')

  async function send (command, name, options) {
    const response = await runtime.inject('main', {
      method: 'POST',
      url: `/cache/${command}`,
      headers: { 'content-type': 'application/json' },
      body: { name, options }
    })
    strictEqual(response.statusCode, 200, response.body)
    return JSON.parse(response.body)
  }

  async function connect (name) {
    const client = await createWorkerCache({ threadId, name, reconnectAttempts: 0 })
    t.after(() => client.close())
    return client
  }

  return { runtime, send, connect, threadId }
}

test('public cache lookups distinguish disabled caches from missing names', async t => {
  const { runtime, send } = await setup(t, false)
  await runtime.start()
  deepStrictEqual(await send('getCache'), { code: 'PLT_GLOBALS_CACHES_DISABLED' })
  deepStrictEqual(await send('getCache', undefined, { throwOnMissing: false }), {})
})

test('globals reuse native clients and release them after an explicit close', async t => {
  const { runtime, send, connect } = await setup(t, true)
  await runtime.start()
  const fallback = await connect('default')
  await fallback.set('key', 42)
  const clients = await Promise.all([
    send('getCache'),
    send('getCache', 'default'),
    send('getCache', 'default', { create: true })
  ])
  ok(clients[0].id)
  for (const client of clients) {
    deepStrictEqual(client, { id: clients[0].id, status: 'ready', value: 42 })
  }

  deepStrictEqual(await send('close'), {})
  const reopened = await send('getCache')
  notStrictEqual(reopened.id, clients[0].id)
  strictEqual(reopened.value, 42)

  const created = await send('createCache', 'users')
  ok(created.id)
  deepStrictEqual(await send('getCache', 'users', { create: true }), created)
  deepStrictEqual(await send('getCaches'), { result: ['default', 'users'] })
  deepStrictEqual(await send('createCache', 'users'), { code: 'PLT_RUNTIME_DUPLICATE_CACHE' })
  deepStrictEqual(await send('deleteCache', 'users'), {})
  deepStrictEqual(await send('deleteCache', 'users'), { code: 'PLT_RUNTIME_CACHE_NOT_FOUND' })
  deepStrictEqual(await send('getCache', 'users'), { code: 'PLT_RUNTIME_CACHE_NOT_FOUND' })
  deepStrictEqual(await send('getCache', 'users', { throwOnMissing: false }), {})

  // Shutdown must drain both the connected default cache and the retrying users client.
  const timeout = t.mock.fn()
  runtime.on('application:worker:stop:timeout', timeout)
  await runtime.close()
  strictEqual(timeout.mock.callCount(), 0)
})

test('ready clients bypass messaging for both lookups and create-on-miss', async t => {
  const { runtime, threadId } = await setup(t, true)
  await runtime.start()
  const messaging = { getThreadId: threadId, send: t.mock.fn(async () => true) }
  const clients = new CacheClients(messaging, abstractLogger)
  t.after(() => clients.close())

  const client = await clients.get('default')
  strictEqual(await clients.get('default'), client)
  strictEqual(await clients.get('default', { create: true }), client)
  strictEqual(messaging.send.mock.callCount(), 1)
  await client.close()
  notStrictEqual(await clients.get('default'), client)
  strictEqual(messaging.send.mock.callCount(), 2)
})

test('deleted clients reconnect by name or close without restarting the application', { timeout: 30000 }, async t => {
  const { runtime, send } = await setup(t, { users: true }, false)
  await runtime.start()
  const application = (await runtime.getWorkers())['main:0'].thread
  const users = await send('observe', 'users')
  ok(users.id)
  deepStrictEqual(await send('deleteCache', 'users'), {})
  deepStrictEqual(await send('getCache', 'users', { throwOnMissing: false }), {})
  await t.waitFor(async () => {
    deepStrictEqual(await send('status'), { id: users.id, status: 'reconnecting' })
  })

  // Recreate through the registry while the original client is still retrying.
  deepStrictEqual(await send('create', 'users'), {})
  await t.waitFor(async () => {
    deepStrictEqual(await send('getCache', 'users'), users)
  }, { timeout: 5000 })

  deepStrictEqual(await send('delete', 'users'), {})
  await t.waitFor(async () => {
    deepStrictEqual(await send('status'), { id: users.id, status: 'closed' })
  }, { timeout: 15000, interval: 200 })
  strictEqual((await runtime.getWorkers())['main:0'].thread, application)
  const replacement = await send('getCache', 'users', { create: true })
  strictEqual(replacement.status, 'ready')
  notStrictEqual(replacement.id, users.id)
})

test('named caches share one internal worker and keep their entries separate', async t => {
  const { runtime, send, connect } = await setup(t, { users: true })
  await runtime.start()
  deepStrictEqual(runtime.getApplicationsIds(), ['main'])
  deepStrictEqual(await send('list'), { result: ['default', 'users'] })
  deepStrictEqual(await send('has', 'default'), { result: true })
  deepStrictEqual(await send('has', 'users'), { result: true })

  const users = await connect('users')
  const other = await connect('users')
  const fallback = await connect('default')
  await users.set('key', 'value')
  strictEqual((await other.get('key')).value, 'value')
  strictEqual(await fallback.get('key'), undefined)

  await runtime.close()
  await t.waitFor(() => strictEqual(users.status, 'closed'))
})

test('an empty registry serializes concurrent creates and recovers after rejected commands', async t => {
  const { runtime, send, connect } = await setup(t, { default: false })
  await runtime.start()
  deepStrictEqual(await send('list'), { result: [] })
  deepStrictEqual(await send('has', 'default'), { result: false })
  strictEqual((await send('create', 'bad', { ttl: -1 })).code, 'PLT_RUNTIME_INVALID_ARGUMENT')

  const results = await Promise.all(Array.from({ length: 5 }, () => send('getCache', 'users', {
    create: true,
    throwOnMissing: false,
    maxEntries: 1
  })))
  ok(results[0].id)
  for (const result of results) {
    deepStrictEqual(result, results[0])
  }
  deepStrictEqual(await send('has', 'users'), { result: true })
  strictEqual((await send('create', 'users')).code, 'PLT_RUNTIME_DUPLICATE_CACHE')
  const users = await connect('users')
  await users.set('first', 1)
  await rejects(users.set('second', 2), { code: 'MEMORIA_FULL' })
  deepStrictEqual(await send('delete', 'users'), {})
  await t.waitFor(() => strictEqual(users.status, 'closed'))
  strictEqual((await send('delete', 'users')).code, 'PLT_RUNTIME_CACHE_NOT_FOUND')
  deepStrictEqual(await send('list'), { result: [] })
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

test('cache recovery respects dynamic creations and static deletions after a shared context overwrite', async t => {
  const workers = trackWorkers(t)
  const { runtime, send, threadId } = await setup(t, { users: true })
  await runtime.start()
  deepStrictEqual(await send('create', 'dynamic', { maxEntries: 1 }), {})
  const original = threadId()
  const client = await send('getCache', 'dynamic')
  ok(client.id)
  await send('delete', 'default')
  await runtime.updateSharedContext({ context: { maintenance: true }, overwrite: true })

  const dynamic = await createWorkerCache({
    name: 'dynamic',
    threadId,
    reconnectInterval: 100,
    connectTimeout: 1000
  })
  t.after(() => dynamic.close())
  await dynamic.set('old', 0)
  let reconnected = false
  dynamic.onReconnect(() => {
    reconnected = true
  })
  await workers.get(original).terminate()

  await t.waitFor(() => ok(reconnected), { timeout: 10000 })
  notStrictEqual(threadId(), original)
  await t.waitFor(async () => {
    deepStrictEqual(await send('getCache', 'dynamic'), client)
  }, { timeout: 10000 })
  deepStrictEqual(await send('list'), { result: ['users', 'dynamic'] })
  strictEqual(await dynamic.get('old'), undefined)
  await dynamic.set('first', 1)
  await rejects(dynamic.set('second', 2), { code: 'MEMORIA_FULL' })
})

test('failed cache setup releases servers created earlier in the same worker', async t => {
  const { runtime } = await setup(t, { bad: { adapter: 'valkey', url: 'redis://localhost/bad' } }, false)
  await rejects(runtime.start(), { code: 'PLT_RUNTIME_INVALID_ARGUMENT' })
})

test('a project without the optional Valkey adapter gets installation instructions', async t => {
  const previous = { ...getGlobal() }
  t.after(() => {
    removeGlobals(Object.keys(getGlobal()))
    updateGlobals(previous)
  })
  updateGlobals({ sharedContext: { get: () => ({}) } })

  // Resolve outside the workspace, where the adapter is installed for integration tests.
  const config = { caches: { users: { adapter: 'redis' } } }
  const capability = create(tmpdir(), config, { applicationId: 'watt:cache' })
  await rejects(capability._start(), {
    code: 'PLT_RUNTIME_MISSING_VALKEY_ADAPTER',
    message: /npm install @platformatic\/memoria-valkey/
  })
})

test('Valkey settings are checked before connecting without disclosing credentials', async t => {
  const { runtime, send } = await setup(t, true)
  await runtime.start()
  for (const options of [
    { url: 'redis://user:secret@localhost/bad' },
    { url: 'valkeys://user:secret%xx@localhost' },
    { url: 'http://localhost' },
    { url: 'valkey://localhost', connection: {} },
    { url: 'valkey://localhost', nodes: ['localhost'] }
  ]) {
    const error = await send('create', 'bad', { adapter: 'valkey', ...options })
    strictEqual(error.code, 'PLT_RUNTIME_INVALID_ARGUMENT')
    doesNotMatch(error.message, /secret/)
  }
  for (const options of [{ prefix: 'bad::prefix' }, { cluster: {} }, { connection: { keyPrefix: 'x' } }]) {
    const error = await send('create', 'bad', { adapter: 'redis', ...options })
    strictEqual(error.code, 'MEMORIA_INVALID_OPTIONS')
  }
  deepStrictEqual(await send('list'), { result: ['default'] })
})

const url = process.env.PLT_TESTS_VALKEY_URL
test('Valkey entries survive deleting and recreating a cache with the Redis alias', { skip: !url }, async t => {
  const prefix = randomUUID()
  const { runtime, send, connect } = await setup(t, { users: { adapter: 'valkey', url, prefix } })
  await runtime.start()
  const users = await connect('users')
  await users.set('key', { id: 1 }, { ttl: 60000 })
  await send('delete', 'users')
  const client = await send('createCache', 'users', { adapter: 'redis', url, prefix })
  deepStrictEqual(client.value, { id: 1 })
  const restored = await connect('users')
  deepStrictEqual((await restored.get('key')).value, { id: 1 })
  await restored.delete('key')
})
