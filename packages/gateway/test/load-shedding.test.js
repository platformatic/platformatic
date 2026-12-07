import { createDirectory, safeRemove } from '@platformatic/foundation'
import { removeGlobals, updateGlobals } from '@platformatic/globals'
import Fastify from 'fastify'
import assert from 'node:assert/strict'
import { symlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { request } from 'undici'
import { create } from '../index.js'
import { createLoadShedding } from '../lib/load-shedding.js'
import { createGatewayInRuntime, REFRESH_TIMEOUT } from './helper.js'
import { calls } from './load-shedding/fixtures/classifier.js'

const fixtures = resolve(import.meta.dirname, 'load-shedding/fixtures')
const classifier = resolve(fixtures, 'classifier.js')
const priorities = { low: { maxELU: 0.5 }, medium: { maxELU: 0.8 } }

function busy (elu, workers = 2) {
  return { elu, maxELU: elu, workers, updatedAt: Date.now() }
}

// Replaces the load published by the runtime with the one chosen by the test
function fakeApplicationsHealth (t) {
  const state = { health: null, readers: [], maxAges: [] }

  updateGlobals({
    applicationsHealth: {
      async getReader (applicationId) {
        state.readers.push(applicationId)

        return function readHealth (maxAge) {
          state.maxAges.push(maxAge)
          return state.health
        }
      }
    }
  })
  t.after(() => removeGlobals(['applicationsHealth']))

  return state
}

async function setup (t, { loadShedding, external = false, withGlobal = true } = {}) {
  const state = withGlobal ? fakeApplicationsHealth(t) : null
  calls.count = 0

  const upstream = Fastify({ forceCloseConnections: true })
  t.after(() => upstream.close())
  let requests = 0
  upstream.get('/page', async () => {
    requests++
    return { ok: true }
  })
  const origin = await upstream.listen({ host: '127.0.0.1', port: 0 })

  const gateway = await create(
    resolve(import.meta.dirname, '..'),
    {
      server: { hostname: '127.0.0.1', port: 0, logger: { level: 'silent' }, forceCloseConnections: true },
      gateway: {
        loadShedding: { classifier, priorities, ...loadShedding },
        applications: [
          external
            ? { id: 'frontend', origin, proxy: { prefix: '/' } }
            : { id: 'frontend', proxy: { prefix: '/', upstream: origin } }
        ]
      },
      watch: false
    },
    { isStandalone: true, isEntrypoint: true }
  )
  t.after(() => gateway.stop())
  await gateway.init()
  await gateway.start()

  const address = gateway.getApplication().listeningOrigin

  async function get (priority) {
    const response = await request(address + '/page', { headers: priority ? { 'x-priority': priority } : {} })
    return { statusCode: response.statusCode, headers: response.headers, body: await response.body.json() }
  }

  return { state, get, requests: () => requests }
}

function assertShed (response, statusCode = 503) {
  assert.equal(response.statusCode, statusCode)
  assert.equal(response.body.statusCode, statusCode)
  assert.equal(response.body.code, 'PLT_GATEWAY_LOAD_SHED')
  assert.equal(response.headers['cache-control'], 'no-store')
}

test('load shedding - proxies everything while the application is not busy', async t => {
  const { state, get, requests } = await setup(t)
  assert.deepEqual(state.readers, ['frontend'])

  state.health = busy(0.5)

  for (const priority of ['low', 'medium', 'high', undefined]) {
    assert.equal((await get(priority)).statusCode, 200)
  }

  assert.equal(requests(), 4)
  assert.equal(calls.count, 0, 'requests are not classified below the lowest threshold')
})

test('load shedding - rejects each priority above its own threshold', async t => {
  const { state, get, requests } = await setup(t)

  state.health = busy(0.7)

  const shed = await get('low')
  assertShed(shed)
  assert.equal(shed.headers['retry-after'], '10')
  assert.equal(shed.body.error, 'Service Unavailable')

  assert.equal((await get('medium')).statusCode, 200)
  assert.equal((await get('high')).statusCode, 200)
  assert.equal((await get()).statusCode, 200)
  assert.equal(requests(), 3, 'a rejected request does not reach the application')

  state.health = busy(0.9)

  assertShed(await get('low'))
  assertShed(await get('medium'))
  assert.equal((await get('high')).statusCode, 200, 'a priority without a threshold is never rejected')
  assert.equal((await get()).statusCode, 200, 'an unclassified request is never rejected')
  assert.equal((await get('not-a-string')).statusCode, 200)
  assert.equal(requests(), 6)

  state.health = busy(0.3)

  assert.equal((await get('low')).statusCode, 200, 'requests are proxied again once the application recovers')
})

test('load shedding - proxies everything without usable data on the load of the application', async t => {
  const { state, get } = await setup(t, { loadShedding: { maxAge: 1234 } })

  state.health = null
  assert.equal((await get('low')).statusCode, 200, 'no data')

  state.health = busy(1, 0)
  assert.equal((await get('low')).statusCode, 200, 'no workers')

  assert.equal(calls.count, 0)
  assert.deepEqual(state.maxAges, [1234, 1234], 'the configured maximum age is the one the data is read with')
})

test('load shedding - supports asynchronous classifiers and survives the failing ones', async t => {
  const { state, get } = await setup(t)

  state.health = busy(0.9)

  assertShed(await get('async-low'))
  assert.equal((await get('throw')).statusCode, 200)
  assert.equal((await get('reject')).statusCode, 200)
  assert.equal(calls.count, 3)
})

test('load shedding - the response to a rejected request can be configured', async t => {
  const { state, get } = await setup(t, { loadShedding: { statusCode: 429, retryAfter: 0 } })

  state.health = busy(0.9)

  const shed = await get('low')
  assertShed(shed, 429)
  assert.equal(shed.body.error, 'Too Many Requests')
  assert.equal(shed.headers['retry-after'], undefined)
})

test('load shedding - accepts a classifier exported by name', async t => {
  const { state, get } = await setup(t, {
    loadShedding: { classifier: resolve(fixtures, 'named-classifier.js') }
  })

  state.health = busy(0.9)

  assertShed(await get('low'))
  assert.equal((await get('high')).statusCode, 200)
})

test('load shedding - rejects a classifier which is not a function', async t => {
  await assert.rejects(
    setup(t, { loadShedding: { classifier: resolve(fixtures, 'invalid-classifier.js') } }),
    { code: 'PLT_GATEWAY_INVALID_LOAD_SHEDDING_CLASSIFIER' }
  )
})

test('load shedding - can be disabled', async t => {
  const { state, get } = await setup(t, { loadShedding: { enabled: false } })
  assert.deepEqual(state.readers, [])

  state.health = busy(1)
  assert.equal((await get('low')).statusCode, 200)
})

test('load shedding - ignores the applications which are not part of the runtime', async t => {
  const { state, get } = await setup(t, { external: true })
  assert.deepEqual(state.readers, [])

  state.health = busy(1)
  assert.equal((await get('low')).statusCode, 200)
})

test('load shedding - is disabled when the runtime does not share the load of the applications', async t => {
  const { get } = await setup(t, { withGlobal: false })
  assert.equal((await get('low')).statusCode, 200)
})

test('load shedding - counts the rejected requests by application and priority', async t => {
  const state = fakeApplicationsHealth(t)
  const counted = []
  const metrics = { loadSheddingShed: { inc: labels => counted.push(labels) } }
  const logger = { warn () {}, debug () {} }

  const loadShedding = await createLoadShedding({
    config: { classifier, priorities },
    root: fixtures,
    logger,
    metrics
  })
  const preHandler = await loadShedding.createPreHandler({ id: 'frontend' })

  function run (priority) {
    const { promise, resolve } = Promise.withResolvers()
    const reply = {
      statusCode: 200,
      headers: {},
      header (name, value) {
        this.headers[name] = value
        return this
      },
      code (statusCode) {
        this.statusCode = statusCode
        return this
      },
      type () {
        return this
      },
      send () {
        resolve('shed')
      }
    }

    preHandler({ headers: { 'x-priority': priority }, log: logger }, reply, () => resolve('proxied'))
    return promise
  }

  state.health = busy(0.7)
  assert.equal(await run('low'), 'shed')
  assert.equal(await run('medium'), 'proxied')

  state.health = busy(0.9)
  assert.equal(await run('medium'), 'shed')
  assert.equal(await run('async-low'), 'shed')

  assert.deepEqual(counted, [
    { application: 'frontend', priority: 'low' },
    { application: 'frontend', priority: 'medium' },
    { application: 'frontend', priority: 'low' }
  ])
})

test('load shedding - rejects low priority requests while an application of the runtime is busy', async t => {
  const applicationRoot = resolve(fixtures, 'app')
  const modulesRoot = resolve(applicationRoot, 'node_modules')

  // Make sure there is @platformatic/node available in the application.
  // We can't simply specify it in the package.json due to circular dependencies.
  await safeRemove(modulesRoot)
  t.after(() => safeRemove(modulesRoot))
  await createDirectory(resolve(modulesRoot, '@platformatic'))
  await symlink(resolve(import.meta.dirname, '../../node'), resolve(modulesRoot, '@platformatic/node'), 'dir')

  const runtime = await createGatewayInRuntime(
    t,
    'gateway-load-shedding',
    {
      gateway: {
        applications: [{ id: 'app', proxy: { prefix: '/app' } }],
        loadShedding: { classifier, priorities: { low: { maxELU: 0.5 } }, retryAfter: 3 },
        refreshTimeout: REFRESH_TIMEOUT
      }
    },
    [{ id: 'app', path: applicationRoot }]
  )

  const address = await runtime.start()

  async function get (path, priority) {
    const response = await request(address + path, { headers: priority ? { 'x-priority': priority } : {} })
    return { statusCode: response.statusCode, headers: response.headers, body: await response.body.json() }
  }

  async function waitForStatus (statusCode) {
    const deadline = Date.now() + 30_000
    let response

    while (Date.now() < deadline) {
      response = await get('/app/page', 'low')

      if (response.statusCode === statusCode) {
        return response
      }

      await sleep(200)
    }

    throw new Error(`Timeout while waiting for a ${statusCode}, last status code: ${response?.statusCode}`)
  }

  assert.equal((await get('/app/page', 'low')).statusCode, 200, 'nothing is rejected while the application is idle')

  assert.equal((await get('/app/busy/on')).statusCode, 200)

  const shed = await waitForStatus(503)
  assertShed(shed)
  assert.equal(shed.headers['retry-after'], '3')
  assert.equal((await get('/app/page', 'high')).statusCode, 200, 'other priorities are still served')
  assert.equal((await get('/app/page')).statusCode, 200)

  // Unclassified, so it reaches the application even while that is busy
  assert.equal((await get('/app/busy/off')).statusCode, 200)

  await waitForStatus(200)
})
