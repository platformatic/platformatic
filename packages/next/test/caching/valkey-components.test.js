import Redis from 'iovalkey'
import msgpack5 from 'msgpack5'
import { deepStrictEqual, notDeepStrictEqual, ok, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { satisfies } from 'semver'
import { fixturesDir, getLogsFromFile, setFixturesDir, updateFile } from '../../../basic/test/helper.js'
import { keyFor, MAP_EXTENSION_TYPE } from '../../lib/caching/valkey-common.js'
import {
  base64ValueMatcher,
  cleanupCache,
  getValkeyUrl,
  prepareRuntimeWithBackend,
  setCacheSettings,
  valkeyPrefix,
  valkeyUser,
  verifyValkeySequence,
  withValkeyUser
} from './helper.js'

const { decode: unpack } = msgpack5({ mapExtension: MAP_EXTENSION_TYPE })

process.setMaxListeners(100)

setFixturesDir(resolve(import.meta.dirname, '../fixtures'))
const configuration = 'caching-components'

// Implicit tags Next.js derives for each tested path, checked on every cache hit
const pageImplicitTags = ['/layout', '/page', '/', '/index']
const routeImplicitTags = ['/layout', '/route', '/route/route']

function implicitTagsLookup (prefix, tags) {
  return [
    'mget',
    ...tags.map(tag => keyFor(valkeyPrefix, prefix, 'components:revalidations', '_N_T_' + tag))
  ]
}

test('should properly use the Valkey cache handler in production to cache pages', async t => {
  const { root, url } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const prefix = await readFile(resolve(root, 'services/frontend/.next/BUILD_ID'), 'utf-8')
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  const monitor = await valkey.monitor()
  const valkeyCalls = []

  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)
  })

  t.after(async () => {
    await monitor.disconnect()
    await valkey.disconnect()
  })

  let version
  let time
  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)

    version = mo[1]
    time = mo[2]
  }

  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)

    deepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'components:values'))

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '604800'],
    ['get', key],
    implicitTagsLookup(prefix, pageImplicitTags)
  ])

  const {
    maxTTL,
    meta: { applicationId, workerId, file },
    value,
    revalidate,
    expire,
    stale,
    tags
  } = unpack(Buffer.from(storedValues[0], 'base64url'))

  deepStrictEqual(
    value.toString(),
    `0:"$@1"\n1:["$","div",null,{"children":["Hello from v",${version}," t",${time}]}]\n`
  )
  deepStrictEqual(tags, ['first', 'second', 'third'])
  deepStrictEqual(expire, 4294967294)
  deepStrictEqual(stale, 300)
  deepStrictEqual(revalidate, 120)
  deepStrictEqual(maxTTL, 86400 * 7)
  deepStrictEqual(applicationId, 'frontend')
  deepStrictEqual(workerId, 0)
  deepStrictEqual(file, 'src/app/page.jsx')
})

test('should properly use the Valkey cache handler in production to cache route handlers', async t => {
  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const prefix = await readFile(resolve(root, 'services/frontend/.next/BUILD_ID'), 'utf-8')
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  const monitor = await valkey.monitor()
  const valkeyCalls = []

  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)
  })

  t.after(async () => {
    await monitor.disconnect()
    await valkey.disconnect()
  })

  let version
  let time
  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route')
    const data = await response.json()
    await completed

    version = data.version
    time = data.time
    ok(typeof version === 'number')
    ok(typeof time === 'number')
  }

  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route')
    const data = await response.json()
    await completed

    deepStrictEqual(data.version, version)
    deepStrictEqual(data.time, time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'components:values'))

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '604800'],
    ['get', key],
    implicitTagsLookup(prefix, routeImplicitTags)
  ])

  const {
    maxTTL,
    meta: { applicationId, workerId, file },
    value,
    revalidate,
    expire,
    stale,
    tags
  } = unpack(Buffer.from(storedValues[0], 'base64url'))

  // The delay is rounded up, so it is 1 as soon as a millisecond passes in the route handler
  const [, delay] = value.toString().match(/"delay":(\d+)/)
  deepStrictEqual(
    value.toString(),
    `0:"$@1"\n1:{"delay":${delay},"version":${version},"time":${time}}\n`
  )
  deepStrictEqual(tags, ['first', 'second', 'third'])
  deepStrictEqual(expire, 4294967294)
  deepStrictEqual(stale, 300)
  deepStrictEqual(revalidate, 120)
  deepStrictEqual(maxTTL, 86400 * 7)
  deepStrictEqual(applicationId, 'frontend')
  deepStrictEqual(workerId, 0)

  // Before 16.4, the server references manifest only lists the "use cache" functions of pages
  const nextPackageJson = JSON.parse(
    await readFile(resolve(root, 'services/frontend/node_modules/next/package.json'), 'utf-8')
  )
  deepStrictEqual(
    file,
    satisfies(nextPackageJson.version, '>=16.4.0') ? 'src/app/route/route.js' : undefined
  )
})

test('should extend TTL when our limit is smaller than the user one', async t => {
  const { root, url } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'], async root => {
    await setCacheSettings(root, cache => {
      cache.maxTTL = 20
    })
  })

  const prefix = await readFile(resolve(root, 'services/frontend/.next/BUILD_ID'), 'utf-8')
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  const monitor = await valkey.monitor()
  const valkeyCalls = []

  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)
  })

  t.after(async () => {
    await monitor.disconnect()
    await valkey.disconnect()
  })

  let version
  let time
  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)

    version = mo[1]
    time = mo[2]
  }

  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    deepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'components:values'))

  verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '20'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '20'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '20'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '20'],
    ['get', key],
    ['expire', key, '20', 'gt'],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '20', 'gt'],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '20', 'gt'],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '20', 'gt'],
    implicitTagsLookup(prefix, pageImplicitTags)
  ])
})

test('should not extend the TTL over the original intended one', async t => {
  const { runtime, root, url } = await prepareRuntimeWithBackend(
    t,
    configuration,
    true,
    false,
    ['frontend'],
    async root => {
      await setCacheSettings(root, cache => {
        cache.maxTTL = 10
      })

      const pageFile = await readFile(resolve(root, 'services/frontend/src/app/route/route.js'), 'utf-8')
      await writeFile(
        resolve(root, 'services/frontend/src/app/route/route.js'),
        pageFile.replace('revalidate: 120', 'revalidate: 11'),
        'utf-8'
      )
    }
  )

  const prefix = await readFile(resolve(root, 'services/frontend/.next/BUILD_ID'), 'utf-8')
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  const monitor = await valkey.monitor()
  const valkeyCalls = []

  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)
  })

  t.after(async () => {
    await monitor.disconnect()
    await valkey.disconnect()
  })

  let version
  let time
  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route')
    const data = await response.json()
    await completed

    version = data.version
    time = data.time
    ok(typeof version === 'number')
    ok(typeof time === 'number')
  }

  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route?delay=3000')
    const data = await response.json()
    await completed

    notDeepStrictEqual(data.version, version)
    notDeepStrictEqual(data.time, time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'components:values'))

  verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '10'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '10'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '10'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '10'],
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '10'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '10'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '10'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '10']
  ])
})

test('should handle deserialization error', async t => {
  const valkey1 = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  const valkey2 = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  const monitor = await valkey2.monitor()
  const cacheCorrupted = Promise.withResolvers()

  await cleanupCache(valkey1)

  t.after(async () => {
    await monitor.disconnect()
    await valkey1.disconnect()
    await valkey2.disconnect()
  })

  monitor.on('monitor', (_, args) => {
    if (args[0] === 'set' && args[2] !== 'invalid') {
      valkey1.set(args[1], 'invalid').then(cacheCorrupted.resolve, cacheCorrupted.reject)
    }
  })

  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route')
    notDeepStrictEqual((await response.json()).time, 0)
    await completed
    await cacheCorrupted.promise
  }

  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route')
    notDeepStrictEqual((await response.json()).time, 0)
    await completed
  }

  await runtime.close()
  const logs = await getLogsFromFile(root)

  ok(
    logs.find(l => {
      return (
        l.msg === 'Cannot deserialize cache value from Valkey' &&
        typeof l.err?.message === 'string' && l.err.message.length > 0
      )
    })
  )
})

test('should handle read error', async t => {
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO')

  const { url, root, runtime } = await prepareRuntimeWithBackend(
    t,
    configuration,
    true,
    false,
    ['frontend'],
    async root => {
      await setCacheSettings(root, cache => {
        cache.url = withValkeyUser(cache.url)
      })
    }
  )

  t.after(async () => {
    await valkey.acl('delUser', valkeyUser)
    await valkey.disconnect()
  })

  const completed = once(runtime, 'application:worker:event:completed')
  const response = await fetch(url + '/route')
  notDeepStrictEqual((await response.json()).time, 0)
  await completed

  await runtime.close()
  const logs = await getLogsFromFile(root)

  ok(
    logs.find(l => {
      return (
        l.msg === 'Cannot read cache value from Valkey' &&
        l.err?.message === "NOPERM User plt-caching-test has no permissions to run the 'get' command"
      )
    })
  )
})

test('should handle refresh error', async t => {
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO', '+GET', '+SET', '+SADD', '+EXPIRE')

  const { url, root, runtime } = await prepareRuntimeWithBackend(
    t,
    configuration,
    true,
    false,
    ['frontend'],
    async root => {
      await setCacheSettings(root, cache => {
        cache.url = withValkeyUser(cache.url)
        cache.maxTTL = 10
      })
    }
  )

  t.after(async () => {
    await valkey.acl('delUser', valkeyUser)
    await valkey.disconnect()
  })

  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route')
    notDeepStrictEqual((await response.json()).time, 0)
    await completed
  }

  await valkey.acl('deluser', valkeyUser)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO', '+GET', '+SET', '-EXPIRE')

  {
    const completed = once(runtime, 'application:worker:event:completed')
    const response = await fetch(url + '/route')
    notDeepStrictEqual((await response.json()).time, 0)
    await completed
  }

  await runtime.close()
  const logs = await getLogsFromFile(root)

  ok(
    logs.find(l => {
      return (
        l.msg === 'Cannot refresh cache key expiration in Valkey' &&
        l.err?.message === "NOPERM User plt-caching-test has no permissions to run the 'expire' command"
      )
    })
  )
})

test('should handle write error', async t => {
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO', '+GET', '-SET')

  const { url, root, runtime } = await prepareRuntimeWithBackend(
    t,
    configuration,
    true,
    false,
    ['frontend'],
    async root => {
      await setCacheSettings(root, cache => {
        cache.url = withValkeyUser(cache.url)
      })
    }
  )

  t.after(async () => {
    await valkey.acl('delUser', valkeyUser)
    await valkey.disconnect()
  })

  const completed = once(runtime, 'application:worker:event:completed')
  const response = await fetch(url + '/route')
  notDeepStrictEqual((await response.json()).time, 0)
  await completed

  await runtime.close()
  const logs = await getLogsFromFile(root)

  ok(
    logs.find(l => {
      return (
        l.msg === 'Cannot write cache value in Valkey' &&
        l.err?.message === "NOPERM User plt-caching-test has no permissions to run the 'set' command"
      )
    })
  )
})

test('should track Next.js cache hit and miss ratio in Prometheus', async t => {
  const { url, runtime } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)

  t.after(async () => {
    await valkey.disconnect()
  })

  let version
  let time
  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)

    version = mo[1]
    time = mo[2]
  }

  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    deepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  const { metrics } = await runtime.getMetrics('json')

  const cacheHit = metrics.find(m => m.name === 'next_components_cache_valkey_hit_count')
  const cacheMiss = metrics.find(m => m.name === 'next_components_cache_valkey_miss_count')

  strictEqual(cacheHit.type, 'counter')
  strictEqual(cacheHit.help, 'Next.js Components Cache (Valkey) Hit Count')
  strictEqual(cacheHit.values[0].labels.applicationId, 'frontend')
  strictEqual(cacheHit.values[0].labels.workerId, 0)
  deepStrictEqual(cacheHit.values[0].value, 1) // One for the page (second request)

  strictEqual(cacheMiss.type, 'counter')
  strictEqual(cacheMiss.help, 'Next.js Components Cache (Valkey) Miss Count')
  strictEqual(cacheMiss.values[0].labels.applicationId, 'frontend')
  strictEqual(cacheMiss.values[0].labels.workerId, 0)
  deepStrictEqual(cacheMiss.values[0].value, 1) // One for the page (first request)
})

test('should properly use the Valkey cache handler in production when using next.config.ts', async t => {
  const { url, root } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'], async root => {
    await rename(resolve(root, 'services/frontend/next.config.mjs'), resolve(root, 'services/frontend/next.config.ts'))
  })

  const prefix = await readFile(resolve(root, 'services/frontend/.next/BUILD_ID'), 'utf-8')
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  const monitor = await valkey.monitor()
  const valkeyCalls = []

  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)
  })

  t.after(async () => {
    await monitor.disconnect()
    await valkey.disconnect()
  })

  let version
  let time
  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)

    version = mo[1]
    time = mo[2]
  }

  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)

    deepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'components:values'))

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '604800'],
    ['get', key],
    implicitTagsLookup(prefix, pageImplicitTags)
  ])

  const {
    maxTTL,
    meta: { applicationId, workerId },
    value,
    revalidate,
    expire,
    stale,
    tags
  } = unpack(Buffer.from(storedValues[0], 'base64url'))

  deepStrictEqual(
    value.toString(),
    `0:"$@1"\n1:["$","div",null,{"children":["Hello from v",${version}," t",${time}]}]\n`
  )
  deepStrictEqual(tags, ['first', 'second', 'third'])
  deepStrictEqual(expire, 4294967294)
  deepStrictEqual(stale, 300)
  deepStrictEqual(revalidate, 120)
  deepStrictEqual(maxTTL, 86400 * 7)
  deepStrictEqual(applicationId, 'frontend')
  deepStrictEqual(workerId, 0)
})

test('should properly use the Valkey cache handler in standalone mode', async t => {
  const { root, url } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'], async root => {
    await updateFile(resolve(root, 'services/frontend/next.config.mjs'), contents => {
      return contents.replace('{}', '{ output: "standalone"}')
    })
  })

  const prefix = await readFile(resolve(root, 'services/frontend/.next/BUILD_ID'), 'utf-8')
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  const monitor = await valkey.monitor()
  const valkeyCalls = []

  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)
  })

  t.after(async () => {
    await monitor.disconnect()
    await valkey.disconnect()
  })

  let version
  let time
  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)

    version = mo[1]
    time = mo[2]
  }

  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)

    deepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'components:values'))

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '604800'],
    ['get', key],
    implicitTagsLookup(prefix, pageImplicitTags)
  ])

  const {
    maxTTL,
    meta: { applicationId, workerId },
    value,
    revalidate,
    expire,
    stale,
    tags
  } = unpack(Buffer.from(storedValues[0], 'base64url'))

  deepStrictEqual(
    value.toString(),
    `0:"$@1"\n1:["$","div",null,{"children":["Hello from v",${version}," t",${time}]}]\n`
  )
  deepStrictEqual(tags, ['first', 'second', 'third'])
  deepStrictEqual(expire, 4294967294)
  deepStrictEqual(stale, 300)
  deepStrictEqual(revalidate, 120)
  deepStrictEqual(maxTTL, 86400 * 7)
  deepStrictEqual(applicationId, 'frontend')
  deepStrictEqual(workerId, 0)
})

test('should properly revalidate tags in Valkey', async t => {
  const { root, runtime, url } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const prefix = await readFile(resolve(root, 'services/frontend/.next/BUILD_ID'), 'utf-8')
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  const monitor = await valkey.monitor()
  const valkeyCalls = []

  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)
  })

  t.after(async () => {
    await monitor.disconnect()
    await valkey.disconnect()
  })

  let version
  let time
  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)

    version = mo[1]
    time = mo[2]
  }

  const revalidated = once(runtime, 'application:worker:event:revalidated')
  {
    const res = await fetch(url + '/revalidate')
    ok(res.status, 200)
  }

  await revalidated

  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    notDeepStrictEqual(mo[1], version)
    notDeepStrictEqual(mo[2], time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'components:values'))

  verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '604800'],
    ['sscan', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '0'],
    ['del', key],
    ['del', keyFor(valkeyPrefix, prefix, 'components:tags', 'first')],
    ['sscan', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '0'],
    ['del', key],
    ['del', keyFor(valkeyPrefix, prefix, 'components:tags', 'second')],
    ['sscan', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '0'],
    ['del', key],
    ['del', keyFor(valkeyPrefix, prefix, 'components:tags', 'third')],
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'first'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'second'), '604800'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'components:tags', 'third'), '604800']
  ])
})

test('should properly revalidate paths in Valkey', async t => {
  const { runtime, url } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)

  t.after(async () => {
    await valkey.disconnect()
  })

  let version
  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)

    version = mo[1]
  }

  const revalidated = once(runtime, 'application:worker:event:revalidated')
  {
    const res = await fetch(url + '/revalidate-path')
    strictEqual(res.status, 200)
  }

  await revalidated

  {
    const response = await fetch(url)
    const data = await response.text()

    const mo = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(mo)
    notDeepStrictEqual(mo[1], version)
  }
})
