import { deepStrictEqual, ok } from 'node:assert'
import { once } from 'node:events'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime, sleep } from './helpers.js'

const fixturesDir = join(import.meta.dirname, '..', 'fixtures')

const operations = {
  'an additional worker': app => app.updateApplicationsResources([{ application: 'other', workers: 2 }]),
  'a replacement worker': app => app.restartApplication('other')
}

for (const [name, operation] of Object.entries(operations)) {
  test(`should not leave workers behind when an application is removed while ${name} is booting`, { timeout: 60000 }, async t => {
    const workers = []
    const trackWorker = worker => {
      if (worker.threadName.startsWith('other:')) {
        workers.push(worker)
      }
    }
    process.on('worker', trackWorker)
    t.after(() => process.off('worker', trackWorker))

    const app = await createRuntime(join(fixturesDir, 'event-loop-delay'), {
      $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.75.1.json',
      entrypoint: 'main',
      server: { hostname: '127.0.0.1', port: 0 },
      applications: [
        { id: 'main', path: './services/main', config: 'platformatic.service.json' },
        { id: 'other', path: './services/main', config: 'platformatic.service.json' }
      ],
      preload: join(fixturesDir, 'slow-boot', 'preload.mjs'),
      logger: { level: 'silent' }
    })
    t.after(() => app.close())

    await app.start()

    const workerCreated = once(process, 'worker')
    const operationCompleted = operation(app).catch(() => {})
    await workerCreated

    // The worker providing the details of the application is chosen randomly, choose the booting one if it is registered
    t.mock.method(Math, 'random', () => 0.99)
    await app.removeApplications(['other'])
    t.mock.restoreAll()
    await operationCompleted

    // The thread ID of a worker is -1 once it has exited. Any other worker can keep the process alive.
    const alive = workers.filter(worker => worker.threadId !== -1).map(worker => worker.threadName)
    await Promise.all(workers.map(worker => worker.terminate()))

    ok(workers.length > 1)
    deepStrictEqual(alive, [])
  })
}

test('should not leave workers behind when a worker is added while its application is being removed', { timeout: 60000 }, async t => {
  const workers = []
  const trackWorker = worker => {
    if (worker.threadName.startsWith('other:')) {
      workers.push(worker)
    }
  }
  process.on('worker', trackWorker)
  t.after(() => process.off('worker', trackWorker))

  const app = await createRuntime(join(fixturesDir, 'event-loop-delay'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.75.1.json',
    entrypoint: 'main',
    server: { hostname: '127.0.0.1', port: 0 },
    applications: [
      { id: 'main', path: './services/main', config: 'platformatic.service.json' },
      { id: 'other', path: './services/main', config: 'platformatic.service.json' }
    ],
    logger: { level: 'silent' }
  })
  t.after(() => app.close())

  await app.start()

  // The interval keeps the worker alive, so that stopping it takes the entire graceful shutdown timeout
  await app.inject('other', { method: 'POST', url: '/stall/start?block=1&period=1000' })

  const stopping = once(app, 'application:stopping')
  const removed = app.removeApplications(['other'])
  await stopping

  // The update can fail after starting the worker, as the application is going away
  const workerStarted = once(app, 'application:worker:started')
  const updated = app.updateApplicationsResources([{ application: 'other', workers: 2 }]).catch(() => {})
  const [{ application, worker }] = await workerStarted
  deepStrictEqual({ application, worker }, { application: 'other', worker: 1 })

  await removed
  await updated

  // The thread ID of a worker is -1 once it has exited. Any other worker can keep the process alive.
  const alive = workers.filter(worker => worker.threadId !== -1).map(worker => worker.threadName)
  await Promise.all(workers.map(worker => worker.terminate()))

  deepStrictEqual(alive, [])
})

const restarts = {
  'a worker is starting': async app => {
    const starting = once(app, 'application:worker:starting')
    app.updateApplicationsResources([{ application: 'other', workers: 2 }]).catch(() => {})
    await starting
  },
  'a crashed worker is waiting to be restarted': async app => {
    const crashed = once(app, 'application:worker:error')
    const workers = await app.getWorkers(true)
    await workers['other:0'].raw.terminate()
    await crashed
  }
}

for (const [name, operation] of Object.entries(restarts)) {
  test(`should not start other workers when an application is removed while ${name}`, { timeout: 60000 }, async t => {
    const workers = []
    const trackWorker = worker => {
      if (worker.threadName.startsWith('other:')) {
        workers.push(worker)
      }
    }
    process.on('worker', trackWorker)
    t.after(() => process.off('worker', trackWorker))

    const restartOnError = 500
    const app = await createRuntime(join(fixturesDir, 'event-loop-delay'), {
      $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.75.1.json',
      entrypoint: 'main',
      server: { hostname: '127.0.0.1', port: 0 },
      applications: [
        { id: 'main', path: './services/main', config: 'platformatic.service.json' },
        { id: 'other', path: './services/main', config: 'platformatic.service.json' }
      ],
      restartOnError,
      logger: { level: 'silent' }
    })
    t.after(() => app.close())

    await app.start()
    await operation(app)

    await app.removeApplications(['other'])
    const removed = workers.length
    await sleep(restartOnError * 3)

    // The thread ID of a worker is -1 once it has exited. Any other worker can keep the process alive.
    const alive = workers.filter(worker => worker.threadId !== -1).map(worker => worker.threadName)
    await Promise.all(workers.map(worker => worker.terminate()))

    deepStrictEqual(alive, [])
    deepStrictEqual(workers.length, removed)
  })
}
