import { deepStrictEqual, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from './helpers.js'

const fixturesDir = join(import.meta.dirname, '..', 'fixtures')

test('should not leave workers behind when closed while a replacement worker is booting', { timeout: 60000 }, async t => {
  const workers = []
  const trackWorker = worker => {
    // Other threads, like the ones of pino, are not managed by the runtime
    if (worker.threadName.startsWith('main:')) {
      workers.push(worker)
    }
  }
  process.on('worker', trackWorker)
  t.after(() => process.off('worker', trackWorker))

  const app = await createRuntime(join(fixturesDir, 'event-loop-delay'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.75.1.json',
    entrypoint: 'main',
    server: { hostname: '127.0.0.1', port: 0 },
    applications: [{ id: 'main', path: './services/main', config: 'platformatic.service.json' }],
    preload: join(fixturesDir, 'slow-boot', 'preload.mjs'),
    logger: { level: 'silent' }
  })
  t.after(() => app.close())

  await app.start()

  const replacementCreated = once(process, 'worker')
  const restarted = app.restartApplication('main').catch(() => {})
  await replacementCreated

  await app.close()

  // The thread ID of a worker is -1 once it has exited. Any other worker can keep the process alive.
  const alive = workers.filter(worker => worker.threadId !== -1).map(worker => worker.threadName)
  await Promise.all(workers.map(worker => worker.terminate()))
  await restarted

  strictEqual(workers.length, 2)
  deepStrictEqual(alive, [])
})
