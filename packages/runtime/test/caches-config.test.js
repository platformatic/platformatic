import { deepStrictEqual, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfiguration } from '../index.js'

async function load (caches) {
  const config = await loadConfiguration(import.meta.dirname, {
    applications: [{ id: 'app', url: 'https://example.com/app' }],
    caches
  })
  return config.caches
}

test('caches distinguish disabled storage from an enabled empty registry', async () => {
  deepStrictEqual(await load(undefined), undefined)
  deepStrictEqual(await load(false), undefined)
  deepStrictEqual(await load({ default: false }), {})

  for (const caches of [true, {}, { default: true }, { default: {} }]) {
    deepStrictEqual(await load(caches), { default: {} })
  }
})

test('named caches can override or disable the implicit default', async () => {
  const memory = { adapter: 'memory', ttl: 5000, staleTtl: 0, maxEntries: 100, expirationResolution: 10 }
  deepStrictEqual(await load({ users: true, disabled: false }), { default: {}, users: {} })
  deepStrictEqual(await load({ default: false, users: memory }), { users: memory })
  deepStrictEqual(await load({ default: { ttl: 100 } }), { default: { ttl: 100 } })
})

test('the runtime passes standalone and cluster options through to the cache capability', async () => {
  const cluster = {
    adapter: 'valkey',
    prefix: 'catalog',
    nodes: [{ host: 'primary', port: 6379 }, 'replica:6380'],
    cluster: { scaleReads: 'all' },
    connection: { tls: {} },
    tracking: 'pubsub',
    maxEntries: 100
  }
  const caches = {
    default: { adapter: 'valkey', url: 'valkey://localhost' },
    users: { adapter: 'redis', url: 'rediss://user:p%40ss@[::1]:6380/2', ttl: 5000 },
    products: cluster
  }
  deepStrictEqual(await load(structuredClone(caches)), caches)
})

test('cache definitions reject invalid option types and unknown adapters', async () => {
  const valkey = { adapter: 'valkey', url: 'valkey://localhost' }
  for (const caches of [
    [],
    { '': true },
    { users: 'memory' },
    { users: { ttl: -1 } },
    { users: { maxEntries: 1.5 } },
    { users: { adapter: 'unknown' } },
    { users: { adapter: 'memory', url: valkey.url } },
    { users: { ...valkey, prefix: 42 } },
    { users: { adapter: 'valkey', url: false } },
    { users: { adapter: 'valkey', connection: 'localhost' } },
    { users: { adapter: 'valkey', nodes: [] } },
    { users: { adapter: 'valkey', cluster: true } },
    { users: { ...valkey, tracking: 'unknown' } }
  ]) {
    await rejects(load(caches), { code: 'PLT_INVALID_ROOT_CONFIGURATION' })
  }
})
