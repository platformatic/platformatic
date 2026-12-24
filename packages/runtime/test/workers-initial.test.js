import { rejects, strictEqual } from 'node:assert'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfiguration, schema } from '../index.js'

async function loadWorkers (rootWorkers, applicationWorkers) {
  const dir = await mkdtemp(join(tmpdir(), 'plt-workers-initial-'))
  const configPath = join(dir, 'platformatic.runtime.json')
  const config = {
    $schema: schema.$id,
    workers: rootWorkers,
    entrypoint: 'svc',
    services: [{ id: 'svc', path: '.', workers: applicationWorkers }]
  }

  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8')

  const loaded = await loadConfiguration(configPath)
  const application = loaded.applications.find(a => a.id === 'svc')
  return { root: loaded.workers, application: application.workers }
}

test('initial workers: dynamic applications start with the initial number of workers', async () => {
  const workers = { dynamic: true, minimum: 2, maximum: 6, total: 10 }
  const { root, application } = await loadWorkers(workers, { initial: 3 })

  strictEqual(root.static, 2)
  strictEqual(application.static, 3)
  strictEqual(application.initial, 3)
  strictEqual(application.dynamic, true)
})

test('initial workers: are not inherited from the runtime workers', async () => {
  const { application } = await loadWorkers({ dynamic: true, initial: 3, minimum: 2, total: 10 })

  strictEqual(application.static, 2)
  strictEqual(application.initial, undefined)
})

test('initial workers: are raised to the minimum workers', async () => {
  const { application } = await loadWorkers({ dynamic: true, minimum: 2, total: 10 }, { initial: 1 })

  strictEqual(application.static, 2)
  strictEqual(application.initial, 2)
})

test('initial workers: are lowered to the maximum workers', async () => {
  const { application } = await loadWorkers({ dynamic: true, maximum: 4, total: 10 }, { initial: 8 })

  strictEqual(application.static, 4)
  strictEqual(application.initial, 4)
})

test('initial workers: are lowered to the total workers when there is no maximum', async () => {
  const { application } = await loadWorkers({ dynamic: true, total: 8 }, { initial: 20 })

  strictEqual(application.static, 8)
  strictEqual(application.initial, 8)
})

test('initial workers: are lowered to the total workers when the maximum is higher', async () => {
  const workers = { dynamic: true, maximum: 12, total: 8 }
  const { application } = await loadWorkers(workers, { initial: 10 })

  strictEqual(application.static, 8)
  strictEqual(application.initial, 8)
})

test('initial workers: are lowered to the available parallelism by default', async () => {
  const { application } = await loadWorkers({ dynamic: true }, { initial: 100000 })

  strictEqual(application.static, availableParallelism())
  strictEqual(application.initial, availableParallelism())
})

test('dynamic workers: the maximum defaults to the total workers', async () => {
  const { application } = await loadWorkers({ dynamic: true, total: 10 })

  strictEqual(application.minimum, 1)
  strictEqual(application.maximum, 10)
  strictEqual(application.static, 1)
})

test('dynamic workers: the maximum is lowered to the total workers', async () => {
  const { root, application } = await loadWorkers({ dynamic: true, maximum: 12, total: 8 })

  strictEqual(root.maximum, 8)
  strictEqual(application.maximum, 8)
})

test('dynamic workers: the application maximum is lowered to the total workers', async () => {
  const { application } = await loadWorkers({ dynamic: true, total: 8 }, { maximum: 12 })

  strictEqual(application.maximum, 8)
})

test('dynamic workers: the minimum is lowered to the maximum', async () => {
  const workers = { dynamic: true, minimum: 5, maximum: 3, total: 10 }
  const { application } = await loadWorkers(workers)

  strictEqual(application.minimum, 3)
  strictEqual(application.maximum, 3)
  strictEqual(application.static, 3)
})

test('dynamic workers: the minimum is lowered to the total workers', async () => {
  const { application } = await loadWorkers({ dynamic: true, minimum: 6, total: 4 }, { initial: 2 })

  strictEqual(application.minimum, 4)
  strictEqual(application.maximum, 4)
  strictEqual(application.initial, 4)
  strictEqual(application.static, 4)
})

test('initial workers: are ignored when the workers are not dynamic', async () => {
  const { application } = await loadWorkers({ dynamic: false }, { initial: 4 })

  strictEqual(application.static, 1)
})

test('initial workers: are ignored by an application with a fixed number of workers', async () => {
  const workers = { dynamic: false, static: 2, initial: 4 }
  const { application } = await loadWorkers({ dynamic: true }, workers)

  strictEqual(application.static, 2)
  strictEqual(application.dynamic, false)
})

test('initial workers: default to the minimum workers', async () => {
  const { root, application } = await loadWorkers({ dynamic: true, minimum: 3, total: 10 })

  strictEqual(root.static, 3)
  strictEqual(application.static, 3)
})

test('initial workers: default to the minimum workers of the application', async () => {
  const { application } = await loadWorkers({ dynamic: true, total: 10 }, { minimum: 4 })

  strictEqual(application.static, 4)
})

test('initial workers: default to the application minimum, not the runtime one', async () => {
  const workers = { dynamic: true, minimum: 2, total: 10 }
  const { root, application } = await loadWorkers(workers, { minimum: 1 })

  strictEqual(root.static, 2)
  strictEqual(application.static, 1)
})

test('initial workers: static is ignored when the workers are dynamic', async () => {
  const { root, application } = await loadWorkers(
    { dynamic: true, static: 4, total: 10 },
    { static: 5 }
  )

  strictEqual(root.static, 1)
  strictEqual(application.static, 1)
})

test('initial workers: must be a positive integer', async () => {
  await rejects(
    () => loadWorkers({ dynamic: true }, { initial: 1.5 }),
    /Service "svc" initial workers must be a positive integer/
  )
})
