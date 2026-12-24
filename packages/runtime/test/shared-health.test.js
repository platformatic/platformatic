import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { request } from 'undici'
import { SharedHealthReader, SharedHealthWriter } from '../lib/shared-health.js'
import { createRuntime } from './helpers.js'

const fixturesDir = join(import.meta.dirname, '..', 'fixtures')

async function readHealth (entryUrl, application, query = '') {
  const { statusCode, body } = await request(`${entryUrl}/health/${application}${query}`)
  strictEqual(statusCode, 200)
  const { health } = await body.json()
  return health
}

async function waitForHealth (entryUrl, application, predicate, timeout = 30_000) {
  const deadline = Date.now() + timeout
  let health

  while (Date.now() < deadline) {
    health = await readHealth(entryUrl, application)

    if (health && predicate(health)) {
      return health
    }

    await sleep(200)
  }

  throw new Error(`Timeout while waiting for the health of ${application}, last value: ${JSON.stringify(health)}`)
}

test('the shared health round-trips the load of an application', () => {
  const writer = new SharedHealthWriter()
  const reader = new SharedHealthReader(writer.buffer)
  const now = Date.now()

  const slot = writer.getSlot('a')
  strictEqual(slot, 0)
  strictEqual(writer.getSlot('a'), 0, 'the slot of an application never changes')
  strictEqual(writer.getSlot('b'), 1)
  strictEqual(writer.size, 2)
  deepStrictEqual([...writer.applications()], ['a', 'b'])

  strictEqual(reader.read(slot, 5000, now), null, 'a slot which was never written has no data')

  strictEqual(writer.write('a', { elu: 0.123456, maxELU: 0.75, workers: 3 }, now), true)
  deepStrictEqual(reader.read(slot, 5000, now + 100), { elu: 0.123456, maxELU: 0.75, workers: 3, updatedAt: now })
  strictEqual(reader.read(writer.getSlot('b'), 5000, now), null, 'slots are independent')

  strictEqual(writer.write('unknown', { elu: 1, maxELU: 1, workers: 1 }, now), false)
})

test('the shared health reports stale data as missing', () => {
  const writer = new SharedHealthWriter()
  const reader = new SharedHealthReader(writer.buffer)
  const now = Date.now()
  const slot = writer.getSlot('a')

  writer.write('a', { elu: 0.5, maxELU: 0.5, workers: 1 }, now)

  ok(reader.read(slot, 5000, now + 5000))
  strictEqual(reader.read(slot, 5000, now + 5001), null)
  ok(reader.read(slot, 10_000, now + 5001), 'the maximum age is chosen by the reader')
  strictEqual(reader.read(slot, 5000, now - 1), null, 'a clock moving backwards is not trusted')
  strictEqual(reader.read(-1, 5000, now), null, 'an application without a slot has no data')
})

test('the shared health survives the wrap of the 32 bit timestamp', () => {
  const writer = new SharedHealthWriter()
  const reader = new SharedHealthReader(writer.buffer)
  const slot = writer.getSlot('a')

  // 100 ms before the low 32 bits of the epoch wrap
  const now = 2 ** 32 * 400 - 100
  writer.write('a', { elu: 0.5, maxELU: 0.5, workers: 1 }, now)

  deepStrictEqual(reader.read(slot, 5000, now + 300), { elu: 0.5, maxELU: 0.5, workers: 1, updatedAt: now })
  strictEqual(reader.read(slot, 5000, now + 6000), null)
})

test('the shared health clamps the utilization and stops assigning slots when full', () => {
  const writer = new SharedHealthWriter(2)
  const reader = new SharedHealthReader(writer.buffer)
  const now = Date.now()

  writer.getSlot('a')
  writer.getSlot('b')
  strictEqual(writer.getSlot('c'), -1)
  strictEqual(writer.getSlot('a'), 0, 'known applications keep their slot when the table is full')

  writer.write('a', { elu: 1.2, maxELU: NaN, workers: 1 }, now)
  deepStrictEqual(reader.read(0, 5000, now), { elu: 1, maxELU: 0, workers: 1, updatedAt: now })
})

test('an application can read the load of another application from the shared memory', async t => {
  const configFile = join(fixturesDir, 'shared-health', 'watt.config.mjs')
  const app = await createRuntime(configFile, null, { isProduction: true })
  t.after(() => app.close())

  const { 'observer:0': entryUrl } = await app.start()

  // Health checks are disabled in the fixture: asking for a reader is what starts the collection
  const idle = await waitForHealth(entryUrl, 'target', health => health.workers === 2)
  ok(idle.elu >= 0 && idle.elu < 0.5, `the idle target should not be busy, got ${idle.elu}`)
  ok(idle.maxELU >= idle.elu)
  ok(Date.now() - idle.updatedAt < 5000)

  {
    const { statusCode } = await request(`${entryUrl}/busy/on`, { method: 'POST' })
    strictEqual(statusCode, 200)
  }

  const busy = await waitForHealth(entryUrl, 'target', health => health.elu > 0.6)
  strictEqual(busy.workers, 2)
  ok(busy.maxELU >= busy.elu)

  {
    const { statusCode } = await request(`${entryUrl}/busy/off`, { method: 'POST' })
    strictEqual(statusCode, 200)
  }

  await waitForHealth(entryUrl, 'target', health => health.elu < 0.5)

  // The observer can read its own load too
  const own = await waitForHealth(entryUrl, 'observer', health => health.workers === 1)
  ok(own.elu >= 0 && own.elu <= 1)

  // Unknown applications never have data, and so does any application when the data is too old
  strictEqual(await readHealth(entryUrl, 'unknown'), null)
  strictEqual(await readHealth(entryUrl, 'target', '?maxAge=-1'), null)
})

test('the shared health reports an application without running workers', async t => {
  const configFile = join(fixturesDir, 'shared-health', 'watt.config.mjs')
  const app = await createRuntime(configFile, null, { isProduction: true })
  t.after(() => app.close())

  const { 'observer:0': entryUrl } = await app.start()

  await waitForHealth(entryUrl, 'target', health => health.workers === 2)
  await app.stopApplication('target')

  const stopped = await waitForHealth(entryUrl, 'target', health => health.workers === 0)
  strictEqual(stopped.elu, 0)
  strictEqual(stopped.maxELU, 0)
})
