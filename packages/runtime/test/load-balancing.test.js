import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { join } from 'node:path'
import { test } from 'node:test'
import { request } from 'undici'
import { createTargetSelector, selectLeastInflight } from '../lib/routing.js'
import { createRuntime } from './helpers.js'

const fixturesDir = join(import.meta.dirname, '..', 'fixtures')

async function spread (t, config, count) {
  const app = await createRuntime(join(fixturesDir, 'load-balancing', config), null, { isProduction: true })
  const { 'caller:0': entryUrl } = await app.start()

  t.after(async () => {
    await app.close()
  })

  const { statusCode, body } = await request(`${entryUrl}/spread?count=${count}`)
  strictEqual(statusCode, 200)
  return body.json()
}

test('selectLeastInflight chooses the target with the fewest inflight requests', () => {
  const targets = [
    { threadId: 1, inflight: 2 },
    { threadId: 2, inflight: 1 },
    { threadId: 3, inflight: 3 },
    { threadId: 4, inflight: 1 }
  ]

  strictEqual(selectLeastInflight(targets), targets[1])
  strictEqual(selectLeastInflight([targets[2], targets[0]]), targets[0])
  strictEqual(selectLeastInflight([targets[0]]), targets[0])
})

test('selectLeastInflight keeps the round-robin order when the targets are equally busy', () => {
  const idle = [
    { threadId: 1, inflight: 0 },
    { threadId: 2, inflight: 0 }
  ]
  const busy = [
    { threadId: 1, inflight: 2 },
    { threadId: 2, inflight: 2 }
  ]

  strictEqual(selectLeastInflight(idle), idle[0])
  strictEqual(selectLeastInflight(busy), busy[0])
})

test('createTargetSelector leaves round-robin to the interceptor', () => {
  const selector = createTargetSelector('least-inflight')
  const targets = [{ inflight: 1 }, { inflight: 0 }]

  // The interceptor calls the hook as (req, targets, ctx)
  strictEqual(selector({}, targets, {}), targets[1])
  strictEqual(createTargetSelector('round-robin'), undefined)
  strictEqual(createTargetSelector(undefined), undefined)
})

test('requests are distributed in round-robin by default', async t => {
  const { slow, workers } = await spread(t, 'round-robin/watt.config.mjs', 4)

  // The worker which is waiting on the slow request keeps receiving its share
  deepStrictEqual(workers.toSorted(), [0, 0, 1, 1])
  ok(slow === 0 || slow === 1)
})

test('least-inflight avoids the worker which has yet to answer', async t => {
  const { slow, workers } = await spread(t, 'least-inflight/watt.config.mjs', 4)
  const other = slow === 0 ? 1 : 0

  deepStrictEqual(workers, [other, other, other, other])
})
