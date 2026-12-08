import { createDirectory, safeRemove } from '@platformatic/foundation'
import { removeGlobals, updateGlobals } from '@platformatic/globals'
import Fastify from 'fastify'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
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

async function setup (t, { loadShedding, external = false, withGlobal = true, forceCloseConnections = true } = {}) {
  const state = withGlobal ? fakeApplicationsHealth(t) : null
  calls.count = 0

  const upstream = Fastify({ forceCloseConnections: true })
  t.after(() => upstream.close())
  let requests = 0
  upstream.get('/page', async () => {
    requests++
    return { ok: true }
  })

  // Responds when the test calls the function pushed to "held"
  const held = []
  upstream.get('/slow', async () => {
    requests++
    await new Promise(resolve => held.push(resolve))
    return { ok: true }
  })
  const origin = await upstream.listen({ host: '127.0.0.1', port: 0 })

  const gateway = await create(
    resolve(import.meta.dirname, '..'),
    {
      server: { hostname: '127.0.0.1', port: 0, logger: { level: 'silent' }, forceCloseConnections },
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
  let stopping
  function stop () {
    stopping ??= gateway.stop()
    return stopping
  }
  t.after(stop)
  await gateway.init()
  await gateway.start()

  const address = gateway.getApplication().listeningOrigin

  async function get (priority, path = '/page', options = {}) {
    const response = await request(address + path, { headers: priority ? { 'x-priority': priority } : {}, ...options })
    return { statusCode: response.statusCode, headers: response.headers, body: await response.body.json() }
  }

  return { state, get, held, stop, requests: () => requests }
}

async function waitFor (condition, message) {
  const deadline = Date.now() + 10_000

  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timeout while waiting for ${message}`)
    }

    await sleep(10)
  }
}

// Runs the hook of an application against requests whose responses are completed by the test
async function createLimited (t, priorities, config = {}) {
  const state = fakeApplicationsHealth(t)
  const counted = { shed: [], queued: [] }
  const metrics = {
    loadSheddingShed: { inc: labels => counted.shed.push(labels) },
    loadSheddingQueued: { inc: labels => counted.queued.push(labels) }
  }
  const logger = { warn () {}, debug () {} }
  calls.count = 0

  const loadShedding = await createLoadShedding({
    config: { classifier, priorities, ...config },
    root: fixtures,
    logger,
    metrics
  })
  const preHandler = await loadShedding.createPreHandler({ id: 'frontend' })

  function send (priority) {
    const raw = new EventEmitter()
    raw.destroyed = false

    const sent = {
      outcome: 'waiting',
      // The response completed or the client left, which look the same from here
      close () {
        raw.destroyed = true
        raw.emit('close')
      }
    }

    const reply = {
      raw,
      header () {
        return this
      },
      code () {
        return this
      },
      type () {
        return this
      },
      send () {
        sent.outcome = 'shed'
      }
    }

    preHandler({ headers: { 'x-priority': priority }, log: logger }, reply, () => {
      sent.outcome = 'proxied'
    })

    return sent
  }

  return { state, counted, send, loadShedding }
}

function outcomes (...sent) {
  return sent.map(s => s.outcome)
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
  const { state, counted, send } = await createLimited(t, priorities)

  state.health = busy(0.7)
  assert.equal(send('low').outcome, 'shed')
  assert.equal(send('medium').outcome, 'proxied')

  state.health = busy(0.9)
  assert.equal(send('medium').outcome, 'shed')

  const asynchronous = send('async-low')
  await sleep(0)
  assert.equal(asynchronous.outcome, 'shed')

  assert.deepEqual(counted.shed, [
    { application: 'frontend', priority: 'low' },
    { application: 'frontend', priority: 'medium' },
    { application: 'frontend', priority: 'low' }
  ])
  assert.deepEqual(counted.queued, [])
})

test('load shedding - limits the requests of a priority which are in flight to a busy application', async t => {
  const { state, counted, send } = await createLimited(t, { low: { maxELU: 0.5, concurrency: 2 } })

  state.health = busy(0.7)

  const first = send('low')
  const second = send('low')
  const third = send('low')
  assert.deepEqual(outcomes(first, second, third), ['proxied', 'proxied', 'shed'])
  assert.equal(send('high').outcome, 'proxied', 'other priorities are not limited')

  first.close()
  assert.equal(send('low').outcome, 'proxied', 'a completed request makes room for another one')
  assert.equal(send('low').outcome, 'shed')

  assert.deepEqual(counted.shed, [
    { application: 'frontend', priority: 'low' },
    { application: 'frontend', priority: 'low' }
  ])
  assert.deepEqual(counted.queued, [], 'nothing waits without maxWait')
})

test('load shedding - requests above the concurrency wait for one in flight to complete', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { state, counted, send } = await createLimited(t, { low: { maxELU: 0.5, concurrency: 1, maxWait: 1000 } })

  state.health = busy(0.7)

  const first = send('low')
  const second = send('low')
  t.mock.timers.tick(600)
  const third = send('low')
  assert.deepEqual(outcomes(first, second, third), ['proxied', 'waiting', 'waiting'])
  assert.deepEqual(counted.queued, [
    { application: 'frontend', priority: 'low' },
    { application: 'frontend', priority: 'low' }
  ])

  first.close()
  assert.deepEqual(outcomes(second, third), ['proxied', 'waiting'], 'requests are admitted in arrival order')

  t.mock.timers.tick(600)
  assert.equal(third.outcome, 'waiting', 'each request waits for its own maxWait')

  t.mock.timers.tick(400)
  assert.equal(third.outcome, 'shed', 'a request which waited for too long is rejected')
  assert.deepEqual(counted.shed, [{ application: 'frontend', priority: 'low' }])

  second.close()
  assert.equal(send('low').outcome, 'proxied', 'a request which was rejected while waiting does not occupy a slot')

  t.mock.timers.tick(5000)
  assert.equal(second.outcome, 'proxied', 'the timer of an admitted request is cleared')
})

test('load shedding - bounds the requests which are waiting', async t => {
  const { state, send, loadShedding } = await createLimited(t, {
    low: { maxELU: 0.5, concurrency: 1, maxWait: 60_000, maxQueue: 2 }
  })
  t.after(() => loadShedding.close())

  state.health = busy(0.7)

  const sent = [send('low'), send('low'), send('low'), send('low')]
  assert.deepEqual(outcomes(...sent), ['proxied', 'waiting', 'waiting', 'shed'])
})

test('load shedding - rejects right away a priority which has no concurrency', async t => {
  const { state, counted, send } = await createLimited(t, { low: { maxELU: 0.5, maxWait: 60_000 } })

  state.health = busy(0.7)

  assert.equal(send('low').outcome, 'shed')
  assert.deepEqual(counted.queued, [])
})

test('load shedding - drops the requests whose client left while waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { state, counted, send } = await createLimited(t, { low: { maxELU: 0.5, concurrency: 1, maxWait: 1000 } })

  state.health = busy(0.7)

  const first = send('low')
  const second = send('low')
  const third = send('low')

  second.close()
  first.close()
  assert.deepEqual(outcomes(second, third), ['waiting', 'proxied'], 'the slot goes to the next request still waiting')

  t.mock.timers.tick(5000)
  assert.equal(second.outcome, 'waiting', 'the request is neither proxied nor answered')
  assert.deepEqual(counted.shed, [])
})

test('load shedding - does not admit a request whose client left while it was classified', async t => {
  const { state, send } = await createLimited(t, { low: { maxELU: 0.5, concurrency: 1 } })

  state.health = busy(0.7)

  const gone = send('async-low')
  gone.close()
  await sleep(0)
  assert.equal(gone.outcome, 'waiting')

  assert.equal(send('low').outcome, 'proxied', 'the slot was not taken')
})

test('load shedding - releases the waiting requests gradually once the application is not busy', async t => {
  const { state, send, loadShedding } = await createLimited(t, {
    low: { maxELU: 0.5, concurrency: 1, maxWait: 60_000 }
  })
  t.after(() => loadShedding.close())

  state.health = busy(0.7)

  const first = send('low')
  const waiting = [send('low'), send('low'), send('low'), send('low'), send('low')]
  assert.deepEqual(outcomes(...waiting), ['waiting', 'waiting', 'waiting', 'waiting', 'waiting'])

  state.health = busy(0.3)
  assert.equal(calls.count, 6)
  assert.equal(send('low').outcome, 'proxied', 'new requests are not limited anymore')
  assert.equal(calls.count, 6, 'nor classified')
  assert.deepEqual(outcomes(...waiting), ['waiting', 'waiting', 'waiting', 'waiting', 'waiting'])

  first.close()
  assert.deepEqual(outcomes(...waiting), ['proxied', 'proxied', 'waiting', 'waiting', 'waiting'])

  // The load not being known is treated in the same way
  state.health = null
  waiting[0].close()
  assert.deepEqual(outcomes(...waiting), ['proxied', 'proxied', 'proxied', 'proxied', 'waiting'])

  // Busy again with three requests in flight, which is above the concurrency
  state.health = busy(0.7)
  waiting[1].close()
  waiting[2].close()
  assert.equal(waiting[4].outcome, 'waiting')
  assert.equal(send('low').outcome, 'waiting')

  waiting[3].close()
  assert.equal(waiting[4].outcome, 'proxied', 'requests are admitted again below the concurrency')
})

test('load shedding - rejects the waiting requests when closing', async t => {
  const { state, counted, send, loadShedding } = await createLimited(t, {
    low: { maxELU: 0.5, concurrency: 1, maxWait: 60_000 }
  })

  state.health = busy(0.7)

  const first = send('low')
  const second = send('low')
  const third = send('low')

  loadShedding.close()
  assert.deepEqual(outcomes(first, second, third), ['proxied', 'shed', 'shed'])
  assert.equal(counted.shed.length, 2)
})

test('load shedding - holds a request until the one in flight is answered', async t => {
  const { state, get, held, requests } = await setup(t, {
    loadShedding: { priorities: { low: { maxELU: 0.5, concurrency: 1, maxWait: 30_000 } } }
  })

  state.health = busy(0.7)

  const first = get('low', '/slow')
  await waitFor(() => held.length === 1, 'the first request to reach the application')

  const abort = new AbortController()
  const second = get('low', '/slow', { signal: abort.signal })
  const third = get('low', '/slow')

  await sleep(200)
  assert.equal(requests(), 1, 'only one request is in flight')
  assert.equal((await get('high')).statusCode, 200, 'other priorities are served in the meantime')
  assert.equal(requests(), 2)

  // The second request is abandoned while waiting, so the third takes the slot
  abort.abort()
  await assert.rejects(second, { name: 'AbortError' })
  await sleep(100)

  held[0]()
  assert.equal((await first).statusCode, 200)

  await waitFor(() => held.length === 2, 'the waiting request to reach the application')
  assert.equal(requests(), 3)
  held[1]()
  assert.equal((await third).statusCode, 200)

  assert.equal((await get('low')).statusCode, 200, 'the slot is free again')
  assert.equal(requests(), 4, 'the abandoned request never reached the application')
})

test('load shedding - rejects a request which waited for too long', async t => {
  const { state, get, held, requests } = await setup(t, {
    loadShedding: { priorities: { low: { maxELU: 0.5, concurrency: 1, maxWait: 300 } } }
  })

  state.health = busy(0.7)

  const first = get('low', '/slow')
  await waitFor(() => held.length === 1, 'the first request to reach the application')

  const start = Date.now()
  const shed = await get('low', '/slow')
  assertShed(shed)
  assert.equal(shed.headers['retry-after'], '10')
  assert.ok(Date.now() - start >= 250, 'the request waited before being rejected')
  assert.equal(requests(), 1)

  held[0]()
  assert.equal((await first).statusCode, 200)
})

test('load shedding - rejects the waiting requests when the gateway stops', async t => {
  const { state, get, held, stop } = await setup(t, {
    forceCloseConnections: false,
    loadShedding: { priorities: { low: { maxELU: 0.5, concurrency: 1, maxWait: 60_000 } } }
  })

  state.health = busy(0.7)

  const first = get('low', '/slow')
  await waitFor(() => held.length === 1, 'the first request to reach the application')

  const second = get('low', '/slow')
  await sleep(200)

  const stopping = stop()
  assertShed(await second)

  held[0]()
  assert.equal((await first).statusCode, 200)
  await stopping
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
