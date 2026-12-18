import { deepStrictEqual, throws } from 'node:assert'
import { deepEqual, equal, ok } from 'node:assert/strict'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import { getMemoryInfo } from '../lib/metrics.js'
import { getArrayDifference, topologicalLevels, topologicalSort } from '../lib/utils.js'

test('getArrayDifference', async () => {
  const a = [1, 2, 3]
  const b = [2, 3, 4]

  deepEqual(getArrayDifference(a, b), [1])
  deepEqual(getArrayDifference(b, a), [4])
})

test('getMemoryInfo - should get the host memory info', async () => {
  const memInfo = await getMemoryInfo()
  equal(memInfo.scope, 'host')
  ok(memInfo.used > 0)
  ok(memInfo.total > 0)
  ok(memInfo.used <= memInfo.total)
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

  deepEqual(await getMemoryInfo(), { scope: 'cgroup-v2', used: 500, total: 1000 })
})

test('getMemoryInfo - should not count inactive cached files in a cgroup v1', async t => {
  mockCgroupFiles(t, {
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': '1000\n',
    '/sys/fs/cgroup/memory/memory.usage_in_bytes': '850\n',
    '/sys/fs/cgroup/memory/memory.stat': 'inactive_file 10\ntotal_inactive_file 350\ntotal_active_file 50\n'
  })

  deepEqual(await getMemoryInfo(), { scope: 'cgroup-v1', used: 500, total: 1000 })
})

test('getMemoryInfo - should count all the memory if the cgroup statistics are not available', async t => {
  mockCgroupFiles(t, {
    '/sys/fs/cgroup/memory.max': '1000\n',
    '/sys/fs/cgroup/memory.current': '850\n'
  })

  deepEqual(await getMemoryInfo(), { scope: 'cgroup-v2', used: 850, total: 1000 })
})

test('getMemoryInfo - should not return a negative usage if the cgroup files changed between the reads', async t => {
  mockCgroupFiles(t, {
    '/sys/fs/cgroup/memory.max': '1000\n',
    '/sys/fs/cgroup/memory.current': '300\n',
    '/sys/fs/cgroup/memory.stat': 'inactive_file 350\n'
  })

  deepEqual(await getMemoryInfo(), { scope: 'cgroup-v2', used: 0, total: 1000 })
})

test('topologicalSort - should properly sort simple linear dependency', () => {
  const graph = new Map([
    ['A', ['B']],
    ['B', ['C']],
    ['C', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['C', 'B', 'A'])
})

test('topologicalSort - should properly sort multiple independent nodes', () => {
  const graph = new Map([
    ['A', ['B']],
    ['B', []],
    ['C', ['D']],
    ['D', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['B', 'A', 'D', 'C'])
})

test('topologicalSort - should properly sort complex dependency graph', () => {
  // A -> B -> D
  // A -> C -> D
  // E -> F
  const graph = new Map([
    ['A', ['B', 'C']],
    ['B', ['D']],
    ['C', ['D']],
    ['D', []],
    ['E', ['F']],
    ['F', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['D', 'B', 'C', 'A', 'F', 'E'])
})

test('topologicalSort - should properly sort diamond dependencies', () => {
  // A -> B -> D
  // A -> C -> D
  const graph = new Map([
    ['A', ['B', 'C']],
    ['B', ['D']],
    ['C', ['D']],
    ['D', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['D', 'B', 'C', 'A'])
})

test('topologicalSort - should properly sort a empty graph', () => {
  deepStrictEqual(topologicalSort(new Map()), [])
})

test('topologicalSort - should properly sort a single node with no dependencies', () => {
  const graph = new Map([['A', []]])
  deepStrictEqual(topologicalSort(graph), ['A'])
})

test('topologicalSort - should properly detect circular dependencies', () => {
  // A -> B -> C -> A (circular)
  const graph = new Map([
    ['A', ['B']],
    ['B', ['C']],
    ['C', ['A']]
  ])

  throws(
    () => topologicalSort(graph),
    err => {
      deepStrictEqual(err.message, 'Detected a cycle in the applications dependencies: A -> B -> C -> A')
      return true
    }
  )
})

test('topologicalSort - should properly detect self-referencing nodes', () => {
  const graph = new Map([['A', ['A']]])

  throws(
    () => topologicalSort(graph),
    err => {
      deepStrictEqual(err.message, 'Detected a cycle in the applications dependencies: A -> A')
      return true
    }
  )
})

test('topologicalSort - should properly detect circular dependencies in a complex graph', () => {
  // A -> B -> C
  // D -> E -> F -> D (circular)
  const graph = new Map([
    ['A', ['B']],
    ['B', ['C']],
    ['C', []],
    ['D', ['E']],
    ['E', ['F']],
    ['F', ['D']]
  ])

  throws(
    () => topologicalSort(graph),
    err => {
      deepStrictEqual(err.message, 'Detected a cycle in the applications dependencies: D -> E -> F -> D')
      return true
    }
  )
})

test('topologicalSort - should properly sort multiple paths to same node', () => {
  // A -> C
  // B -> C
  // C -> D
  const graph = new Map([
    ['A', ['C']],
    ['B', ['C']],
    ['C', ['D']],
    ['D', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['D', 'C', 'A', 'B'])
})

test('topologicalSort - should properly sort deep dependency chain', () => {
  // A -> B -> C -> D -> E -> F
  const graph = new Map([
    ['A', ['B']],
    ['B', ['C']],
    ['C', ['D']],
    ['D', ['E']],
    ['E', ['F']],
    ['F', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['F', 'E', 'D', 'C', 'B', 'A'])
})

test('topologicalSort - should properly sort forest graphs (multiple disconnected trees)', () => {
  // Tree 1: A -> B
  // Tree 2: C -> D
  // Tree 3: E (standalone)
  const graph = new Map([
    ['A', ['B']],
    ['B', []],
    ['C', ['D']],
    ['D', []],
    ['E', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['B', 'A', 'D', 'C', 'E'])
})

test('topologicalSort - should properly sort shared dependency', () => {
  // A -> D
  // B -> D
  // C -> D
  // D -> E
  const graph = new Map([
    ['A', ['D']],
    ['B', ['D']],
    ['C', ['D']],
    ['D', ['E']],
    ['E', []]
  ])

  deepStrictEqual(topologicalSort(graph), ['E', 'D', 'A', 'B', 'C'])
})

test('topologicalLevels - should group independent nodes in the same level', () => {
  const graph = new Map([
    ['db', []],
    ['app', []],
    ['gateway', ['db', 'app']]
  ])

  const sorted = topologicalSort(graph)
  const levels = topologicalLevels(sorted, graph)

  deepStrictEqual(levels.length, 2)
  deepStrictEqual(levels[0].sort(), ['app', 'db'])
  deepStrictEqual(levels[1], ['gateway'])
})

test('topologicalLevels - should handle a linear dependency chain', () => {
  const graph = new Map([
    ['A', ['B']],
    ['B', ['C']],
    ['C', []]
  ])

  const sorted = topologicalSort(graph)
  const levels = topologicalLevels(sorted, graph)

  deepStrictEqual(levels.length, 3)
  deepStrictEqual(levels[0], ['C'])
  deepStrictEqual(levels[1], ['B'])
  deepStrictEqual(levels[2], ['A'])
})

test('topologicalLevels - should handle all independent nodes', () => {
  const graph = new Map([
    ['A', []],
    ['B', []],
    ['C', []]
  ])

  const sorted = topologicalSort(graph)
  const levels = topologicalLevels(sorted, graph)

  deepStrictEqual(levels.length, 1)
  deepStrictEqual(levels[0].sort(), ['A', 'B', 'C'])
})

test('topologicalLevels - should handle diamond dependencies', () => {
  const graph = new Map([
    ['A', ['B', 'C']],
    ['B', ['D']],
    ['C', ['D']],
    ['D', []]
  ])

  const sorted = topologicalSort(graph)
  const levels = topologicalLevels(sorted, graph)

  deepStrictEqual(levels.length, 3)
  deepStrictEqual(levels[0], ['D'])
  deepStrictEqual(levels[1].sort(), ['B', 'C'])
  deepStrictEqual(levels[2], ['A'])
})

test('topologicalLevels - should handle empty graph', () => {
  const graph = new Map()

  const sorted = topologicalSort(graph)
  const levels = topologicalLevels(sorted, graph)

  deepStrictEqual(levels, [])
})

test('topologicalLevels - should handle single node', () => {
  const graph = new Map([['A', []]])

  const sorted = topologicalSort(graph)
  const levels = topologicalLevels(sorted, graph)

  deepStrictEqual(levels.length, 1)
  deepStrictEqual(levels[0], ['A'])
})
