import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { finalizeApplication } from '../../lib/config.js'
import { PredictiveApplicationScaler } from '../../lib/predictive-scaling.js'
import { kWorkerStartTime, kWorkerStatus } from '../../lib/worker/symbols.js'
import { createWorkersConfig } from './helpers.js'

const memoryKey = Symbol.for('scaler-priorities-memory')
const memoryUrl = new URL('../../lib/memory.js', import.meta.url).href
const hook = registerHooks({
  load (url, context, nextLoad) {
    if (url !== memoryUrl) return nextLoad(url, context)
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export async function readMemory () { return globalThis[Symbol.for("scaler-priorities-memory")]() }'
    }
  }
})
const { PredictiveWorkersScaler } = await import('../../lib/predictive-worker-scaler.js')
hook.deregister()

// Every application is { id, count, wanted, heap, inCooldown, workers }.
// `maxMemory` is compared with the heap of all the running workers.
async function setup (t, applications, config = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 })
  t.mock.method(process.memoryUsage, 'rss', () => 0)

  const applicationsByScaler = new Map()
  const originalProcess = PredictiveApplicationScaler.prototype.process
  t.mock.method(PredictiveApplicationScaler.prototype, 'process', function (now) {
    if (!applicationsByScaler.has(this)) {
      const scaledApplications = applications.filter(app => app.workers?.dynamic !== false)
      applicationsByScaler.set(this, scaledApplications[applicationsByScaler.size])
    }
    originalProcess.call(this, now)
    const application = applicationsByScaler.get(this)
    return application.inCooldown ? application.count : application.wanted ?? application.count
  })
  t.mock.getter(PredictiveApplicationScaler.prototype, 'desiredTargetCount', function () {
    return applicationsByScaler.get(this).wanted ?? null
  })

  globalThis[memoryKey] = async () => {
    let used = 0
    for (const application of applications) {
      used += application.count * (application.heap ?? 1)
    }
    return { scope: 'host', used, total: 1_000_000 }
  }

  const logs = []
  const errors = []
  const runtime = new EventEmitter()
  runtime.logger = {
    info (message) { logs.push(message) },
    warn () {},
    error (...args) { errors.push(args) }
  }
  runtime.getWorkers = async () => {
    const workers = {}
    for (const { id, count } of applications) {
      for (let i = 0; i < count; i++) {
        workers[`${id}:${i}`] = {
          application: id, raw: { [kWorkerStatus]: 'started', [kWorkerStartTime]: 1000 }
        }
      }
    }
    return workers
  }

  let updates = []
  runtime.updateApplicationsResources = async changes => {
    for (const { application: id, workers } of changes) {
      updates.push([id, workers])
      const application = applications.find(application => application.id === id)
      for (let i = application.count; i < workers; i++) {
        runtime.emit('application:worker:started', { application: id, worker: i })
      }
      for (let i = workers; i < application.count; i++) {
        runtime.emit('application:worker:exited', { application: id, worker: i })
      }
      application.count = workers
      runtime.emit('application:resources:workers:updated', { application: id, workers })
    }
  }

  const runtimeWorkersConfig = await createWorkersConfig({
    processIntervalMs: 1000,
    total: 100,
    maxMemory: 1_000_000,
    redistributionMs: 1,
    alphaUp: 1,
    alphaDown: 1,
    betaUp: 0,
    betaDown: 0,
    dynamic: true,
    ...config
  })
  const scaler = new PredictiveWorkersScaler(runtime, runtimeWorkersConfig)
  for (const { id, workers = {} } of applications) {
    await scaler.add(finalizeApplication({ workers: runtimeWorkersConfig }, { id, workers: { ...workers } }))
  }
  await scaler.start()
  t.after(() => scaler.stop())

  async function runRound () {
    updates = []
    t.mock.timers.tick(1000)
    for (let i = 0; i < 20; i++) await setImmediate()
    return updates
  }

  function sampleHeap () {
    for (const { id, count, heap = 1 } of applications) {
      for (let i = 0; i < count; i++) {
        runtime.emit('application:worker:health:metrics', {
          application: id, id: `${id}:${i}`, currentHealth: { heapUsed: heap }
        })
      }
    }
  }

  return {
    logs,
    errors,
    runtime,
    async round () {
      sampleHeap()
      const roundUpdates = await runRound()
      assert.deepEqual(errors, [])
      return roundUpdates
    },
    async failedRound () {
      sampleHeap()
      return runRound()
    }
  }
}

test('the highest priority scales up first', async t => {
  const { round } = await setup(t, [
    { id: 'reports', count: 1, wanted: 10 },
    { id: 'api', count: 4, wanted: 5, workers: { priority: 10 } }
  ])
  assert.deepEqual(await round(), [['api', 5]])
  assert.deepEqual(await round(), [['reports', 2]])
})

test('the relative increase decides between equal priorities', async t => {
  const { round } = await setup(t, [
    { id: 'reports', count: 1, wanted: 10 },
    { id: 'api', count: 4, wanted: 5, workers: { priority: 10 } },
    { id: 'web', count: 2, wanted: 4, workers: { priority: 10 } }
  ])
  assert.deepEqual(await round(), [['web', 3]])
})

test('a negative priority is lower than the default one', async t => {
  const { round } = await setup(t, [
    { id: 'reports', count: 1, wanted: 10, workers: { priority: -1 } },
    { id: 'api', count: 4, wanted: 5 }
  ])
  assert.deepEqual(await round(), [['api', 5]])
})

test('a worker is taken from a busy lower priority app when the total is reached', async t => {
  const { round, logs } = await setup(t, [
    { id: 'api', count: 2, wanted: 3, workers: { priority: 10 } },
    { id: 'reports', count: 6, wanted: 9 }
  ], { total: 8 })
  assert.deepEqual(await round(), [['reports', 5]])
  assert.deepEqual(await round(), [['api', 3]])
  assert.deepEqual(logs, [
    'Scaling down the "reports" app to 5 workers to free resources for the "api" app with a higher priority',
    'Scaling up the "api" app to 3 workers'
  ])
})

test('a worker is not taken when there is enough room', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 2, wanted: 3, workers: { priority: 10 } },
    { id: 'reports', count: 5 }
  ], { total: 8 })
  assert.deepEqual(await round(), [['api', 3]])
})

test('a worker is not taken when a normal scale-down frees enough room', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 2, wanted: 3, workers: { priority: 10 } },
    { id: 'idle', count: 3, wanted: 2 },
    { id: 'reports', count: 3, workers: { priority: -1 } }
  ], { total: 8 })
  assert.deepEqual(await round(), [['idle', 2], ['api', 3]])
})

test('a worker is not taken in the same round as a normal scale-down', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 2, wanted: 3, workers: { priority: 10 } },
    { id: 'idle', count: 3, wanted: 2 },
    { id: 'reports', count: 4, workers: { priority: -1 } }
  ], { total: 8 })
  // One more worker is still missing after the normal scale-down
  assert.deepEqual(await round(), [['idle', 2]])
  assert.deepEqual(await round(), [['reports', 3]])
  assert.deepEqual(await round(), [['api', 3]])
})

test('the lowest priority gives up a worker first, but never goes below its minimum', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 1, wanted: 4, workers: { priority: 10 } },
    { id: 'web', count: 3, workers: { priority: 5 } },
    { id: 'reports', count: 3, wanted: 9, workers: { minimum: 2 } }
  ], { total: 7 })
  assert.deepEqual(await round(), [['reports', 2]])
  assert.deepEqual(await round(), [['api', 2]])
  assert.deepEqual(await round(), [['web', 2]])
  assert.deepEqual(await round(), [['api', 3]])
})

test('the smallest shortage decides which of equal priorities gives up a worker', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 1, wanted: 2, workers: { priority: 10 } },
    // (6 - 3) / 3 = 100%
    { id: 'reports', count: 4, wanted: 6 },
    // (3 - 2) / 2 = 50%
    { id: 'emails', count: 3, wanted: 3 }
  ], { total: 8 })
  assert.deepEqual(await round(), [['emails', 2]])
  assert.deepEqual(await round(), [['api', 2]])
})

test('workers are never taken from an equal or higher priority', async t => {
  const { round } = await setup(t, [
    { id: 'payments', count: 4, workers: { priority: 20 } },
    { id: 'api', count: 2, wanted: 3, workers: { priority: 10 } },
    { id: 'web', count: 2, workers: { priority: 10 } }
  ], { total: 8 })
  assert.deepEqual(await round(), [])
})

test('workers are never taken from an app with a fixed number of workers', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 2, wanted: 3, workers: { priority: 10 } },
    { id: 'fixed', count: 6, workers: { static: 6, dynamic: false } }
  ], { total: 8 })
  assert.deepEqual(await round(), [])
})

test('an app at its maximum does not hold back the lower priorities', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 4, wanted: 4, workers: { priority: 10, maximum: 4 } },
    { id: 'reports', count: 2, wanted: 3 }
  ], { total: 8 })
  assert.deepEqual(await round(), [['reports', 3]])
})

test('lower priorities do not scale up while a higher one waits', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 1, wanted: 2, heap: 400, workers: { priority: 10 } },
    { id: 'reports', count: 1, wanted: 2, heap: 100 }
  ], { maxMemory: 700 })
  // reports is at its minimum, its own new worker would fit in the free 200
  assert.deepEqual(await round(), [])
})

test('workers are taken one by one until there is enough memory', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 1, wanted: 2, heap: 400, workers: { priority: 10 } },
    { id: 'reports', count: 4, wanted: 8, heap: 150 }
  ], { maxMemory: 1100 })
  // 100 is free
  assert.deepEqual(await round(), [['reports', 3]])
  // 250 is free, but the memory of the stopped worker might not be visible yet
  for (let i = 0; i < 19; i++) {
    assert.deepEqual(await round(), [])
  }
  assert.deepEqual(await round(), [['reports', 2]])
  // 400 is free
  assert.deepEqual(await round(), [['api', 2]])
})

test('a worker is not taken for memory soon after any other worker stopped', async t => {
  const idle = { id: 'idle', count: 2, heap: 10, workers: { priority: 10 } }
  const api = { id: 'api', count: 1, heap: 400, workers: { priority: 10 } }
  const { round } = await setup(t, [
    api,
    idle,
    { id: 'reports', count: 5, heap: 150 }
  ], { maxMemory: 1200 })
  idle.wanted = 1
  assert.deepEqual(await round(), [['idle', 1]])
  api.wanted = 2
  for (let i = 0; i < 19; i++) {
    assert.deepEqual(await round(), [])
  }
  assert.deepEqual(await round(), [['reports', 4]])
})

test('an app that fits in memory goes before an equal priority that does not', async t => {
  const { round } = await setup(t, [
    { id: 'large', count: 1, wanted: 4, heap: 400, workers: { priority: 10 } },
    { id: 'small', count: 1, wanted: 2, heap: 100, workers: { priority: 10 } },
    { id: 'reports', count: 3, heap: 100 }
  ], { maxMemory: 1000 })
  assert.deepEqual(await round(), [['small', 2]])
})

test('workers for the whole step can be taken from different apps', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 1, wanted: 4, workers: { priority: 10 } },
    { id: 'reports', count: 4 },
    { id: 'emails', count: 2, workers: { priority: -1 } }
  ], { total: 8, maxScaleUpStep: 3 })
  // One worker fits, two more are missing
  assert.deepEqual(await round(), [['api', 2]])
  assert.deepEqual(await round(), [['emails', 1], ['reports', 3]])
  assert.deepEqual(await round(), [['api', 4]])
})

test('several workers can be taken from the same app', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 1, wanted: 4, workers: { priority: 10 } },
    { id: 'reports', count: 6 }
  ], { total: 8, maxScaleUpStep: 3 })
  assert.deepEqual(await round(), [['api', 2]])
  assert.deepEqual(await round(), [['reports', 4]])
  assert.deepEqual(await round(), [['api', 4]])
})

test('an app gets as many workers as fit when not enough of them can be taken', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 1, wanted: 4, workers: { priority: 10 } },
    { id: 'reports', count: 6, workers: { minimum: 5 } }
  ], { total: 8, maxScaleUpStep: 3 })
  assert.deepEqual(await round(), [['api', 2]])
  assert.deepEqual(await round(), [['reports', 5]])
  assert.deepEqual(await round(), [['api', 3]])
  assert.deepEqual(await round(), [])
})

test('an app in its own cooldown does not hold back the lower priorities', async t => {
  const api = { id: 'api', count: 2, wanted: 4, inCooldown: true, workers: { priority: 10 } }
  const { round } = await setup(t, [
    api,
    { id: 'reports', count: 2, wanted: 4 }
  ], { total: 5 })
  assert.deepEqual(await round(), [['reports', 3]])

  // It still needs a worker after the cooldown, so it takes the place back
  api.inCooldown = false
  assert.deepEqual(await round(), [['reports', 2]])
  assert.deepEqual(await round(), [['api', 3]])
})

test('an app in its own cooldown does not hold back equal priorities', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 2, wanted: 4, inCooldown: true },
    { id: 'reports', count: 2, wanted: 4 }
  ], { total: 5 })
  assert.deepEqual(await round(), [['reports', 3]])
})

test('an app without heap data does not hold back the lower priorities', async t => {
  const { round } = await setup(t, [
    { id: 'api', count: 2, wanted: 4, heap: NaN, workers: { priority: 10 } },
    { id: 'reports', count: 2, wanted: 4 }
  ])
  globalThis[memoryKey] = async () => ({ scope: 'host', used: 0, total: 1_000_000 })
  assert.deepEqual(await round(), [['reports', 3]])
})

test('an app does not scale up when a worker could not be taken for it', async t => {
  const applications = [
    { id: 'api', count: 2, wanted: 3, workers: { priority: 10 } },
    { id: 'reports', count: 6 }
  ]
  const { failedRound, runtime, errors } = await setup(t, applications, { total: 8 })
  const updates = []
  runtime.updateApplicationsResources = async changes => {
    updates.push(...changes)
    throw new Error('failed')
  }
  await failedRound()
  assert.deepEqual(updates, [{ application: 'reports', workers: 5 }])
  assert.equal(errors.length, 1)
})

function createApplicationScaler (cooldowns = {}) {
  const smoothing = { redistributionMs: 1, alphaUp: 1, alphaDown: 1, betaUp: 0, betaDown: 0 }
  return new PredictiveApplicationScaler({
    minimum: 1,
    maximum: 10,
    cooldowns: { scaleUpAfterScaleUpMs: 0, scaleUpAfterScaleDownMs: 0, ...cooldowns },
    metrics: { elu: { ...smoothing, threshold: 0.8 } }
  })
}

test('the desired target ignores the cooldowns', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const applicationScaler = createApplicationScaler({ scaleUpAfterScaleDownMs: 5000 })
  assert.equal(applicationScaler.desiredTargetCount, null)

  applicationScaler.addWorker('app:0', 90000)
  applicationScaler.addWorker('app:1', 90000)
  applicationScaler.syncWorkersCount(2)
  // A worker is taken
  applicationScaler.setTargetCount(1)
  applicationScaler.removeWorker('app:1', 100000)

  applicationScaler.addSample('elu', 'app:0', 101000, 1)
  assert.equal(applicationScaler.process(101000), 1)
  assert.ok(applicationScaler.desiredTargetCount > 1)

  // The cooldown is counted from the taking
  applicationScaler.addSample('elu', 'app:0', 105000, 1)
  assert.equal(applicationScaler.process(105000), applicationScaler.desiredTargetCount)

  // There are no new samples
  assert.equal(applicationScaler.process(105000), null)
  assert.equal(applicationScaler.desiredTargetCount, null)
})

test('a requested worker is forgotten when a worker is taken', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 })
  const applicationScaler = createApplicationScaler()
  applicationScaler.addWorker('app:0', 90000)
  applicationScaler.addWorker('app:1', 90000)
  applicationScaler.syncWorkersCount(2)

  applicationScaler.setTargetCount(4)
  applicationScaler.setTargetCount(3)
  // The runtime reports the new count when the worker is stopped
  applicationScaler.syncWorkersCount(3)
  const { pending, targetCount } = applicationScaler.getDiagnostics()
  assert.equal(targetCount, 3)
  assert.deepEqual(pending.map(({ expectedCount }) => expectedCount), [3])
})
