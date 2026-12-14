import { deepStrictEqual, doesNotMatch, rejects, strictEqual } from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { kInternalApplications } from '../lib/runtime.js'
import { createRuntime } from './helpers.js'

const root = join(import.meta.dirname, '../fixtures')
// Both applications deliberately share the same name.
const id = 'watt:main'
const targetUrl = `/${encodeURIComponent(id)}`

async function setup (t, options = {}, context = {}) {
  // Observe lifecycle, commands, unexpected integrations and notifications without a public worker handle.
  const state = new Int32Array(new SharedArrayBuffer(20))
  const runtime = await createRuntime(root, {
    applications: [{ id: 'main', path: './monorepo/serviceAppWithLogger' }],
    watch: false,
    restartOnError: 10,
    ...options
  }, {
    [kInternalApplications]: [{ id: 'main', module: join(root, 'internal-application.js'), config: { state } }],
    ...context
  })
  t.after(() => runtime.close())
  return { runtime, state }
}

test('internal applications surround user applications and stay out of public APIs and metrics', async t => {
  const { runtime, state } = await setup(t, { metrics: true })
  const events = []
  runtime.on('application:worker:started', ({ application }) => events.push([application, Atomics.load(state, 0)]))
  runtime.on('application:stopped', application => events.push([application, Atomics.load(state, 1)]))
  await runtime.start()

  deepStrictEqual(events, [['main', 1]])
  deepStrictEqual(runtime.getApplicationsIds(), ['main'])
  deepStrictEqual(Object.keys(await runtime.getWorkers(true)), ['main:0'])
  await rejects(runtime.getApplication(id), { code: 'PLT_RUNTIME_APPLICATION_NOT_FOUND' })
  await rejects(runtime.stopApplication(id), { code: 'PLT_RUNTIME_APPLICATION_NOT_FOUND' })
  await rejects(runtime.addApplications([{ id }]), { code: 'PLT_RUNTIME_INVALID_ARGUMENT' })
  await runtime.updateMetricsConfig({ labels: { test: 'updated' } })
  doesNotMatch(JSON.stringify(await runtime.getMetrics()), /watt:main/)

  await runtime.restart()
  deepStrictEqual([...state], [1, 0, 0, 0, 0])
  await runtime.close()
  deepStrictEqual(events.at(-1), ['main', 0])
  strictEqual(state[1], 1)
})

test('build mode skips internal applications', async t => {
  const { runtime, state } = await setup(t, {}, { build: true })
  await runtime.start()
  strictEqual(state[0], 0)
})

test('internal workers can message an already started peer during startup and recovery', async t => {
  const module = join(root, 'internal-application.js')
  const state = new Int32Array(new SharedArrayBuffer(24))
  const { runtime } = await setup(t, {}, {
    [kInternalApplications]: [
      { id: 'main', module, config: { state: new Int32Array(new SharedArrayBuffer(20)) } },
      { id: 'client', module, config: { state, peer: id } }
    ]
  })

  await runtime.start()
  strictEqual(Atomics.load(state, 5), 1)
  Atomics.store(state, 2, 1)
  await t.waitFor(() => strictEqual(Atomics.load(state, 5), 2), { timeout: 10000 })
})

test('explicit messaging survives an internal worker crash without exposing it through discovery', async t => {
  const { runtime, state } = await setup(t, {
    applications: [{ id: 'main', path: './internal-messaging' }]
  })
  await runtime.start()

  async function roundtrip (notifications, query) {
    // The start counter advances before the new worker is broadcast to its peers.
    const result = await t.waitFor(async () => {
      const response = await runtime.inject('main', { method: 'GET', url: targetUrl, query })
      strictEqual(response.statusCode, 200, response.body)
      return response
    })
    deepStrictEqual(JSON.parse(result.body), { response: 'hello', applications: ['main'], workers: [], affinity: null })
    await t.waitFor(() => strictEqual(Atomics.load(state, 4), notifications))
  }

  await roundtrip(1)
  Atomics.store(state, 2, 1)
  await t.waitFor(() => strictEqual(Atomics.load(state, 0), 2), { timeout: 10000 })
  await roundtrip(2, { affinity: 'test' })
  await runtime.close()
  strictEqual(state[1], 1)
})

test('explicit messaging to an internal application respects channel policies', async t => {
  const { runtime } = await setup(t, {
    applications: [{ id: 'main', path: './internal-messaging' }],
    policies: { deny: { main: [id] } }
  })
  await runtime.start()
  const result = await runtime.inject('main', { method: 'GET', url: targetUrl })
  strictEqual(result.statusCode, 500)
  strictEqual(JSON.parse(result.body).message.includes('Communication channels are disabled'), true)
})

test('ELU supervision replaces unhealthy internal workers without publishing their samples', async t => {
  const { runtime, state } = await setup(t, {
    metrics: false,
    health: { enabled: true, gracePeriod: 10, interval: 1000, maxELU: 0.8, maxUnhealthyChecks: 1 }
  })
  const samples = new Set()
  runtime.on('application:worker:health:metrics', ({ application }) => samples.add(application))
  await runtime.start()
  Atomics.store(state, 2, 2)
  await t.waitFor(() => strictEqual(Atomics.load(state, 1), 1), { timeout: 15000 })
  strictEqual(state[0], 2)
  deepStrictEqual([...samples], ['main'])
})
