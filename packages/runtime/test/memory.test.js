import assert from 'node:assert/strict'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import { createMemoryReader } from '../lib/memory.js'
import { getMemoryInfo } from '../lib/metrics.js'

test('memory readings are cached, shared by concurrent callers and keep the detected scope', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 })
  const calls = []
  let used = 100
  const readMemory = createMemoryReader({
    ttlMs: 1000,
    read: async options => {
      calls.push(options)
      return { scope: 'cgroup-v2', used: used++, total: 1000 }
    }
  })

  const [first, second] = await Promise.all([readMemory(), readMemory()])
  assert.deepStrictEqual(first, { scope: 'cgroup-v2', used: 100, total: 1000 })
  assert.strictEqual(second, first)
  assert.deepStrictEqual(calls, [{ scope: undefined }])

  t.mock.timers.tick(999)
  assert.strictEqual((await readMemory()).used, 100)
  assert.strictEqual(calls.length, 1)

  t.mock.timers.tick(1)
  assert.strictEqual((await readMemory()).used, 101)
  assert.deepStrictEqual(calls[1], { scope: 'cgroup-v2' })
})

test('a failed memory read is not cached', async () => {
  let fail = true
  const readMemory = createMemoryReader({
    read: async () => {
      if (fail) throw new Error('unavailable')
      return { scope: 'host', used: 1, total: 2 }
    }
  })

  await assert.rejects(readMemory(), /unavailable/)
  fail = false
  assert.deepStrictEqual(await readMemory(), { scope: 'host', used: 1, total: 2 })
})

function mockCgroupFiles (t, contentsByPath) {
  t.mock.method(fsPromises, 'readFile', async path => {
    if (contentsByPath[path] === undefined) throw new Error(`ENOENT: ${path}`)
    return contentsByPath[path]
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
}

test('getMemoryInfo - should not count inactive cached files in a cgroup v2', async t => {
  mockCgroupFiles(t, {
    '/sys/fs/cgroup/memory.max': '1000\n',
    '/sys/fs/cgroup/memory.current': '850\n',
    '/sys/fs/cgroup/memory.stat': 'anon 450\nfile 400\ninactive_file 350\nactive_file 50\n'
  })

  assert.deepStrictEqual(await getMemoryInfo(), { scope: 'cgroup-v2', used: 500, total: 1000 })
})

test('getMemoryInfo - should not count inactive cached files in a cgroup v1', async t => {
  mockCgroupFiles(t, {
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': '1000\n',
    '/sys/fs/cgroup/memory/memory.usage_in_bytes': '850\n',
    '/sys/fs/cgroup/memory/memory.stat': 'inactive_file 10\ntotal_inactive_file 350\ntotal_active_file 50\n'
  })

  assert.deepStrictEqual(await getMemoryInfo(), { scope: 'cgroup-v1', used: 500, total: 1000 })
})

test('getMemoryInfo - should count all the memory if the cgroup statistics are not available', async t => {
  mockCgroupFiles(t, {
    '/sys/fs/cgroup/memory.max': '1000\n',
    '/sys/fs/cgroup/memory.current': '850\n'
  })

  assert.deepStrictEqual(await getMemoryInfo(), { scope: 'cgroup-v2', used: 850, total: 1000 })
})

test('getMemoryInfo - should not return a negative usage if the cgroup files changed between the reads', async t => {
  mockCgroupFiles(t, {
    '/sys/fs/cgroup/memory.max': '1000\n',
    '/sys/fs/cgroup/memory.current': '300\n',
    '/sys/fs/cgroup/memory.stat': 'inactive_file 350\n'
  })

  assert.deepStrictEqual(await getMemoryInfo(), { scope: 'cgroup-v2', used: 0, total: 1000 })
})
