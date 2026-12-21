import { deepStrictEqual, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfiguration } from '../index.js'

async function load (options) {
  const config = await loadConfiguration(import.meta.dirname, {
    applications: [{ id: 'app', url: 'https://example.com/app' }],
    ...options
  })
  return config.cache
}

test('cache enables only the shared default cache', async () => {
  deepStrictEqual(await load({}), undefined)
  deepStrictEqual(await load({ cache: false }), undefined)
  deepStrictEqual(await load({ cache: true }), {})
  deepStrictEqual(await load({ cache: {} }), {})
  await rejects(load({ caches: { users: true } }), { code: 'PLT_INVALID_ROOT_CONFIGURATION' })
})

test('the runtime passes cache options through to the capability', async () => {
  for (const cache of [
    { adapter: 'memory', ttl: 5000, staleTtl: 0, maxEntries: 100, expirationResolution: 10 },
    { adapter: 'valkey', url: 'valkey://localhost' },
    { adapter: 'redis', url: 'rediss://user:p%40ss@[::1]:6380/2', ttl: 5000 },
    {
      adapter: 'valkey',
      prefix: 'catalog',
      nodes: [{ host: 'primary', port: 6379 }, 'replica:6380'],
      cluster: { scaleReads: 'all' },
      connection: { tls: {} },
      tracking: 'pubsub',
      maxEntries: 100
    }
  ]) {
    deepStrictEqual(await load({ cache: structuredClone(cache) }), cache)
  }
})

test('cache rejects named definitions, invalid option types and unknown adapters', async () => {
  for (const cache of [
    [],
    { default: false },
    { users: { ttl: 100 } },
    { ttl: -1 },
    { maxEntries: 1.5 },
    { adapter: 'unknown' },
    { adapter: 'memory', url: 'valkey://localhost' },
    { adapter: 'valkey', prefix: 42 },
    { adapter: 'valkey', url: false },
    { adapter: 'valkey', connection: 'localhost' },
    { adapter: 'valkey', nodes: [] },
    { adapter: 'valkey', cluster: true },
    { adapter: 'valkey', tracking: 'unknown' }
  ]) {
    await rejects(load({ cache }), { code: 'PLT_INVALID_ROOT_CONFIGURATION' })
  }
})
