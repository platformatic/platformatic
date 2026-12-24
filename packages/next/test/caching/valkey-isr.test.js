import Redis from 'iovalkey'
import msgpack5 from 'msgpack5'
import { deepStrictEqual, notDeepStrictEqual, ok } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { parse, satisfies } from 'semver'
import { fixturesDir, getLogsFromFile, setFixturesDir, updateFile } from '../../../basic/test/helper.js'
import { keyFor, MAP_EXTENSION_TYPE } from '../../lib/caching/valkey-common.js'
import { CacheHandler } from '../../lib/caching/valkey-isr.js'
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
const configuration = 'caching-valkey'

function getPageTags (nextMajor) {
  switch (nextMajor) {
    case 14:
      return ['first', 'second', 'third', '_N_T_/layout', '_N_T_/page', '_N_T_/']
    case 15:
      return ['_N_T_/layout', '_N_T_/page', '_N_T_/', 'first', 'second', 'third']
    default:
      return ['_N_T_/layout', '_N_T_/page', '_N_T_/', '_N_T_/index', 'first', 'second', 'third']
  }
}

function getRouteTags (nextMajor) {
  switch (nextMajor) {
    case 14:
      return ['first', 'second', 'third', '_N_T_/layout', '_N_T_/route', '_N_T_/route/route']
    case 15:
      return ['_N_T_/layout', '_N_T_/route', '_N_T_/route/route', 'first', 'second', 'third']
    default:
      return ['_N_T_/layout', '_N_T_/route', '_N_T_/route/route', 'first', 'second', 'third']
  }
}

// Starting from Next.js 16.3.8, the cached responses are namespaced by the kind and the source route which
// generated them. See getRouteCacheKey in next/dist/server/lib/route-cache-key.js.
function getRouteCacheKey (nextVersion, kind, sourceRoute, pathname) {
  if (!satisfies(nextVersion, '>=16.3.8')) {
    return pathname
  }

  const source = createHash('sha256').update(sourceRoute).digest('hex')
  return `/route-cache/${kind}/${source}/$${pathname}`
}

// Next.js 14 passes no expire time, so its pages are kept twice their revalidate time
function getPageTTL (nextMajor) {
  return nextMajor === 14 ? '240' : '604800'
}

function getTagOperations (prefix, tags, key, ttl) {
  return tags.flatMap(tag => {
    const tagKey = keyFor(valkeyPrefix, prefix, 'tags', tag)
    return [
      ['sadd', tagKey, key],
      ['expire', tagKey, ttl]
    ]
  })
}

test('should properly use the Valkey cache handler in development to cache fetch calls but not pages', async t => {
  const { url } = await prepareRuntimeWithBackend(t, configuration)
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
    notDeepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, 'development', 'values'))

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '240'],
    ['get', key]
  ])

  const {
    value: {
      kind,
      data: { body, status, url: cachedUrl },
      revalidate: revalidateNext
    },
    tags,
    revalidate: revalidatePlt,
    maxTTL,
    applicationId
  } = unpack(Buffer.from(storedValues[0], 'base64url'))

  deepStrictEqual(kind, 'FETCH')
  deepStrictEqual(body, Buffer.from(JSON.stringify({ time: parseInt(time) })).toString('base64'))
  deepStrictEqual(status, 200)
  deepStrictEqual(cachedUrl, 'http://backend.plt.local/time')
  deepStrictEqual(tags, ['first', 'second', 'third'])
  deepStrictEqual(revalidateNext, 120)
  deepStrictEqual(revalidatePlt, 120)
  deepStrictEqual(maxTTL, 86400 * 7)
  deepStrictEqual(applicationId, 'frontend')
})

test('should properly use the Valkey cache handler in production to cache fetch calls and pages', async t => {
  const { url, root } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const nextPackageJson = JSON.parse(
    await readFile(resolve(root, 'services/frontend/node_modules/next/package.json'), 'utf-8')
  )
  const nextMajor = parse(nextPackageJson.version).major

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

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, '(values|tags)'))
  const pageKey = keyFor(
    valkeyPrefix,
    prefix,
    'values',
    getRouteCacheKey(nextPackageJson.version, 'APP_PAGE', '/page', '/index')
  )
  const pageTagOperations = getTagOperations(prefix, getPageTags(nextMajor), pageKey, getPageTTL(nextMajor))

  let storedValues

  switch (nextMajor) {
    case 14:
      storedValues = verifyValkeySequence(valkeyCalls, [
        ['get', key],
        ['get', key],
        ['set', key, base64ValueMatcher, 'EX', '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'first'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'first'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'second'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'second'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'third'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'third'), '240'],
        ['get', key],
        ['set', key, base64ValueMatcher, 'EX', getPageTTL(nextMajor)],
        ...pageTagOperations,
        ['get', key]
      ])
      break
    default:
      storedValues = verifyValkeySequence(valkeyCalls, [
        ['get', key],
        ['get', key],
        ['set', key, base64ValueMatcher, 'EX', '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'first'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'first'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'second'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'second'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'third'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'third'), '240'],
        ['set', key, base64ValueMatcher, 'EX', getPageTTL(nextMajor)],
        ...pageTagOperations,
        ['get', key]
      ])
      break
  }

  {
    const {
      value: {
        kind,
        data: { body, status, url: cachedUrl },
        revalidate: revalidateNext
      },
      tags,
      revalidate: revalidatePlt,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[0], 'base64url'))

    deepStrictEqual(kind, 'FETCH')
    deepStrictEqual(body, Buffer.from(JSON.stringify({ time: parseInt(time) })).toString('base64'))
    deepStrictEqual(status, 200)
    deepStrictEqual(cachedUrl, 'http://backend.plt.local/time')
    deepStrictEqual(tags, ['first', 'second', 'third'])
    deepStrictEqual(revalidateNext, 120)
    deepStrictEqual(revalidatePlt, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }

  {
    const {
      value: { kind, html, headers },
      revalidate,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[1], 'base64url'))

    switch (nextMajor) {
      case 14:
        deepStrictEqual(kind, 'PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], 'first,second,third,_N_T_/layout,_N_T_/page,_N_T_/')
        break
      case 15:
        deepStrictEqual(kind, 'APP_PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], '_N_T_/layout,_N_T_/page,_N_T_/,first,second,third')
        break
      default:
        deepStrictEqual(kind, 'APP_PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], '_N_T_/layout,_N_T_/page,_N_T_/,_N_T_/index,first,second,third')
        break
    }

    ok(html.includes(`<div>Hello from v<!-- -->${version}<!-- --> t<!-- -->${time}</div>`))

    deepStrictEqual(revalidate, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }
})

test('should properly use the Valkey cache handler in development to cache fetch calls but not route handler', async t => {
  const { url } = await prepareRuntimeWithBackend(t, configuration, false)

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
    const response = await fetch(url + '/route')
    const data = await response.json()

    version = data.version
    time = data.time
    ok(typeof version === 'number')
    ok(typeof time === 'number')
  }

  {
    const response = await fetch(url + '/route')
    const data = await response.json()

    notDeepStrictEqual(data.version, version)
    deepStrictEqual(data.time, time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, 'development', 'values'))

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '240'],
    ['get', key]
  ])

  const {
    value: {
      kind,
      data: { body, status, url: cachedUrl },
      revalidate: revalidateNext
    },
    tags,
    revalidate: revalidatePlt,
    maxTTL,
    applicationId
  } = unpack(Buffer.from(storedValues[0], 'base64url'))

  deepStrictEqual(kind, 'FETCH')
  deepStrictEqual(body, Buffer.from(JSON.stringify({ time: parseInt(time) })).toString('base64'))
  deepStrictEqual(status, 200)
  deepStrictEqual(cachedUrl, 'http://backend.plt.local/time-alternative')
  deepStrictEqual(tags, ['first', 'second', 'third'])
  deepStrictEqual(revalidateNext, 120)
  deepStrictEqual(revalidatePlt, 120)
  deepStrictEqual(maxTTL, 86400 * 7)
  deepStrictEqual(applicationId, 'frontend')
})

test('should properly use the Valkey cache handler in production to cache fetch calls and route handler', async t => {
  const { url, root } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const nextPackageJson = JSON.parse(
    await readFile(resolve(root, 'services/frontend/node_modules/next/package.json'), 'utf-8')
  )
  const nextMajor = parse(nextPackageJson.version).major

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
    const response = await fetch(url + '/route')
    const data = await response.json()

    version = data.version
    time = data.time
    ok(typeof version === 'number')
    ok(typeof time === 'number')
  }

  {
    const response = await fetch(url + '/route')
    const data = await response.json()

    deepStrictEqual(data.version, version)
    deepStrictEqual(data.time, time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'values'))
  const routeKey = keyFor(
    valkeyPrefix,
    prefix,
    'values',
    getRouteCacheKey(nextPackageJson.version, 'APP_ROUTE', '/route/route', '/route')
  )

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'first'), '240'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'second'), '240'],
    ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'third'), '240'],
    ['set', key, base64ValueMatcher, 'EX', getPageTTL(nextMajor)],
    ...getTagOperations(prefix, getRouteTags(nextMajor), routeKey, getPageTTL(nextMajor)),
    ['get', key]
  ])

  {
    const {
      value: {
        kind,
        data: { body, status, url: cachedUrl },
        revalidate: revalidateNext
      },
      tags,
      revalidate: revalidatePlt,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[0], 'base64url'))

    deepStrictEqual(kind, 'FETCH')
    deepStrictEqual(body, Buffer.from(JSON.stringify({ time: parseInt(time) })).toString('base64'))
    deepStrictEqual(status, 200)
    deepStrictEqual(cachedUrl, 'http://backend.plt.local/time-alternative')
    deepStrictEqual(tags, ['first', 'second', 'third'])
    deepStrictEqual(revalidateNext, 120)
    deepStrictEqual(revalidatePlt, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }

  {
    const {
      value: { kind, body, headers },
      revalidate,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[1], 'base64url'))

    switch (nextMajor) {
      case 14:
        deepStrictEqual(kind, 'ROUTE')
        deepStrictEqual(headers['x-next-cache-tags'], 'first,second,third,_N_T_/layout,_N_T_/route,_N_T_/route/route')
        break
      case 15:
        deepStrictEqual(kind, 'APP_ROUTE')
        deepStrictEqual(
          headers['x-next-cache-tags'],
          '_N_T_/layout,_N_T_/route,_N_T_/route/route,_N_T_/route,first,second,third'
        )
        break
      default:
        deepStrictEqual(kind, 'APP_ROUTE')
        deepStrictEqual(headers['x-next-cache-tags'], '_N_T_/layout,_N_T_/route,_N_T_/route/route,first,second,third')
        break
    }

    deepStrictEqual({ ...JSON.parse(body), delay: 0 }, { delay: 0, version, time })
    deepStrictEqual(revalidate, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }
})

test('should properly revalidate tags in Valkey', async t => {
  const { runtime, url } = await prepareRuntimeWithBackend(t, configuration)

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

  const key = new RegExp('^' + keyFor(valkeyPrefix, 'development', 'values'))

  verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '240'],
    ['sscan', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '0'],
    ['del', key],
    ['del', keyFor(valkeyPrefix, 'development', 'tags', 'first')],
    ['sscan', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '0'],
    ['del', key],
    ['del', keyFor(valkeyPrefix, 'development', 'tags', 'second')],
    ['sscan', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '0'],
    ['del', key],
    ['del', keyFor(valkeyPrefix, 'development', 'tags', 'third')],
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '240']
  ])
})

test('should revalidate cached pages in production', async t => {
  const { runtime, url } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'])

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)

  t.after(async () => {
    await valkey.disconnect()
  })

  async function getPageValues () {
    const response = await fetch(url)
    const data = await response.text()
    const match = data.match(/<div>Hello from v<!-- -->(.+)<!-- --> t<!-- -->(.+)<\/div>/)
    ok(match)
    return match.slice(1)
  }

  const initial = await getPageValues()
  deepStrictEqual(await getPageValues(), initial)

  const revalidated = once(runtime, 'application:worker:event:revalidated')
  const response = await fetch(url + '/revalidate')
  deepStrictEqual(response.status, 200)
  await revalidated

  const refreshed = await getPageValues()
  notDeepStrictEqual(refreshed[0], initial[0])
  notDeepStrictEqual(refreshed[1], initial[1])
})

test('should not issue an empty DEL when revalidating a tag with no entries', async t => {
  const errors = []
  const logger = {
    trace: () => {},
    error: (obj, msg) => { errors.push({ msg, obj }) }
  }

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  const monitorCollection = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))

  await cleanupCache(valkey)
  const monitor = await monitorCollection.monitor()
  const valkeyCalls = []

  const tagsKey = keyFor(valkeyPrefix, '', 'tags', 'missing')

  const monitorPromise = Promise.withResolvers()
  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)

    if (args[0] === 'del' && args[1] === tagsKey) {
      monitorPromise.resolve()
    }
  })

  t.after(async () => {
    await cleanupCache(valkey)
    await monitor.disconnect()
    await valkey.disconnect()
    await monitorCollection.disconnect()
  })

  const handler = new CacheHandler({ standalone: true, store: valkey, prefix: valkeyPrefix, logger })

  // The tag set has no live entries, so toDelete stays empty. Spreading it into
  // DEL used to issue a keyless DEL, which Valkey rejects with
  // "ERR wrong number of arguments for 'del' command".
  await handler.revalidateTag('missing')
  await monitorPromise.promise

  verifyValkeySequence(valkeyCalls, [
    ['sscan', tagsKey, '0'],
    ['del', tagsKey]
  ])

  deepStrictEqual(errors, [])
})

test('should revalidate page entries using tags from the Next.js cache tags header', async t => {
  const logger = {
    trace: () => {},
    error: (obj, msg) => { console.log('cache error', msg, obj) }
  }

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)

  t.after(async () => {
    await cleanupCache(valkey)
    await valkey.disconnect()
  })

  const handler = new CacheHandler({ standalone: true, store: valkey, prefix: valkeyPrefix, logger })
  const fetchKey = `${valkeyPrefix}:fetch`
  const pageKey = `${valkeyPrefix}:page`
  const tagKey = keyFor(valkeyPrefix, '', 'tags', 'shared')

  await handler.set(fetchKey, { kind: 'FETCH' }, { revalidate: 120, tags: ['shared'] })
  await handler.set(
    pageKey,
    { kind: 'APP_PAGE', headers: { 'x-next-cache-tags': '_N_T_/page,shared' } },
    { revalidate: 120 }
  )

  deepStrictEqual(new Set(await valkey.smembers(tagKey)), new Set([fetchKey, pageKey]))

  await handler.revalidateTag('shared')

  deepStrictEqual(await Promise.all([valkey.get(fetchKey), valkey.get(pageKey), valkey.get(tagKey)]), [null, null, null])
})

test('should extend TTL when our limit is smaller than the user one', async t => {
  const { url } = await prepareRuntimeWithBackend(t, configuration, false, false, false, async root => {
    await setCacheSettings(root, cache => {
      cache.maxTTL = 20
    })
  })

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
    notDeepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  // The exact hash Next.js uses to derive the cache key is an internal
  // implementation detail that can change between Next.js versions, so we
  // match its shape instead of a hardcoded value.
  const key = new RegExp(
    `^${keyFor(valkeyPrefix, 'development', 'values')}:[A-Za-z0-9_-]+$`
  )
  verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '20'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '20'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '20'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '20'],
    ['get', key],
    ['expire', key, '20', 'gt'],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '20', 'gt'],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '20', 'gt'],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '20', 'gt']
  ])
})

test('should not extend the TTL over the original intended one', async t => {
  const { url } = await prepareRuntimeWithBackend(t, configuration, false, false, false, async root => {
    await setCacheSettings(root, cache => {
      cache.maxTTL = 10
    })

    const pageFile = await readFile(resolve(root, 'services/frontend/src/app/route/route.js'), 'utf-8')
    await writeFile(
      resolve(root, 'services/frontend/src/app/route/route.js'),
      pageFile.replace('revalidate = 120', 'revalidate = 11'),
      'utf-8'
    )
  })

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

  let delay
  let version
  let time
  {
    const response = await fetch(url + '/route')
    const data = await response.json()

    version = data.version
    time = data.time
    ok(typeof version === 'number')
    ok(typeof time === 'number')
  }

  {
    const response = await fetch(url + '/route?delay=3000')
    const data = await response.json()

    delay = data.delay
    notDeepStrictEqual(data.version, version)
    deepStrictEqual(data.time, time)
  }

  // The exact hash Next.js uses to derive the cache key is an internal
  // implementation detail that can change between Next.js versions, so we
  // match its shape instead of a hardcoded value.
  const key = new RegExp(
    `^${keyFor(valkeyPrefix, 'development', 'values')}:[A-Za-z0-9_-]+$`
  )

  const baseTTL = 11 - delay
  let ttl

  // Given time scheduling, the TTL might be 1 second less or more than the expected one, check for all of them
  for (const adjust of [-1, 0, 1]) {
    const candidate = (baseTTL + adjust).toString()

    if (valkeyCalls[12][2] === candidate) {
      ttl = candidate
      break
    }
  }

  verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '10'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '10'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '10'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '10'],
    ['get', key],
    ['expire', key, ttl, 'gt'],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), ttl, 'gt'],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), ttl, 'gt'],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), ttl, 'gt']
  ])
})

test('should treat read errors as cache misses', async t => {
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO')

  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration, false, false, false, async root => {
    await setCacheSettings(root, cache => {
      cache.url = withValkeyUser(cache.url)
    })
  })

  t.after(async () => {
    await valkey.acl('delUser', valkeyUser)
    await valkey.disconnect()
  })

  const completed = once(runtime, 'application:worker:event:completed')
  const response = await fetch(url + '/route')
  deepStrictEqual(response.status, 200)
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

test('should treat Valkey being unreachable as a cache miss without hanging', async t => {
  const errors = []
  const logger = {
    trace: () => {},
    error: (obj, msg) => { errors.push({ msg, obj }) }
  }

  // Port 1 is reliably unreachable; this simulates Valkey being down.
  // maxRetriesPerRequest bounds how long a command waits before being rejected,
  // preventing the handler from hanging indefinitely when Valkey is unavailable.
  const store = new Redis('redis://127.0.0.1:1', {
    enableAutoPipelining: true,
    maxRetriesPerRequest: 3,
  })

  t.after(() => store.disconnect(false))

  const handler = new CacheHandler({ standalone: true, store, prefix: valkeyPrefix, logger })
  const key = `${valkeyPrefix}:unreachable`

  const result = await handler.get(key, null, true)
  deepStrictEqual(result, undefined)
  ok(errors.some(e => e.msg === 'Cannot read cache value from Valkey'))
})

test('should serve production pages when Valkey reads fail', async t => {
  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', 'allcommands')

  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'], async root => {
    await setCacheSettings(root, cache => {
      cache.url = withValkeyUser(cache.url)
    })
  })

  t.after(async () => {
    await valkey.acl('delUser', valkeyUser)
    await valkey.disconnect()
  })

  let response = await fetch(url)
  deepStrictEqual(response.status, 200)

  await valkey.acl('deluser', valkeyUser)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO')

  response = await fetch(url)
  deepStrictEqual(response.status, 200)
  ok((await response.text()).includes('Hello from v'))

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

test('should handle deserialization error', async t => {
  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration)

  const valkey = new Redis(
    await getValkeyUrl(resolve(fixturesDir, configuration))
  )

  await cleanupCache(valkey)

  t.after(async () => {
    await valkey.disconnect()
  })

  // The exact hash Next.js uses to derive the cache key is an internal
  // implementation detail that can change between Next.js versions. Rather
  // than hardcoding it, warm the cache with a real request and then discover
  // the key that was actually used, so we can corrupt the right entry.
  const warmCompleted = once(runtime, 'application:worker:event:completed')
  await fetch(url + '/route')
  await warmCompleted

  const keyPattern = `${keyFor(valkeyPrefix, 'development', 'values')}:*`
  let fetchKey
  for (let attempt = 0; attempt < 20 && !fetchKey; attempt++) {
    [fetchKey] = await valkey.keys(keyPattern)
    if (!fetchKey) {
      await sleep(250)
    }
  }
  ok(fetchKey, 'expected the route to have populated a cache entry in Valkey')

  await valkey.set(fetchKey, 'invalid')

  const completed = once(runtime, 'application:worker:event:completed')
  const response = await fetch(url + '/route')
  deepStrictEqual((await response.json()).time, 0)
  await completed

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

test('should handle refresh error', async t => {
  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration, false, false, false, async root => {
    await setCacheSettings(root, cache => {
      cache.url = withValkeyUser(cache.url)
      cache.maxTTL = 10
    })
  })

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)

  // Set the key
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO', '+GET', '+SET', '+SADD', '+EXPIRE')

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

  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration, false, false, false, async root => {
    await setCacheSettings(root, cache => {
      cache.url = withValkeyUser(cache.url)
    })
  })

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

test('should handle refresh error', async t => {
  const { url, root, runtime } = await prepareRuntimeWithBackend(t, configuration, false, false, false, async root => {
    await setCacheSettings(root, cache => {
      cache.url = withValkeyUser(cache.url)
      cache.maxTTL = 20
    })
  })

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)

  // Set the key
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO', '+GET', '+SET', '+SADD', '+EXPIRE')

  t.after(async () => {
    await valkey.acl('delUser', valkeyUser)
    await valkey.disconnect()
  })

  {
    const response = await fetch(url + '/route')
    notDeepStrictEqual((await response.json()).time, 0)
  }

  await valkey.acl('deluser', valkeyUser)
  await valkey.acl('setuser', valkeyUser, 'on', 'nopass', 'allkeys', '+INFO')

  const revalidated = once(runtime, 'application:worker:event:revalidated')
  await fetch(url + '/revalidate')
  await revalidated

  await runtime.close()
  const logs = await getLogsFromFile(root)

  ok(
    logs.find(l => {
      return (
        l.msg === 'Cannot expire cache tags in Valkey' &&
        l.err?.message === "NOPERM User plt-caching-test has no permissions to run the 'sscan' command"
      )
    })
  )
})

test('can be used without the runtime - per-method flag', async t => {
  const logs = []
  const logsPromise = Promise.withResolvers()
  const logger = {
    trace: (obj, msg) => {
      logs.push({ msg, key: obj.key, value: obj.value })

      if (msg === 'cache remove') {
        logsPromise.resolve()
      }
    },
    error: (obj, msg) => { console.log('cache error', msg, obj) }
  }

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  const monitorCollection = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))

  await cleanupCache(valkey)
  const monitor = await monitorCollection.monitor()
  const valkeyCalls = []

  const monitorPromise = Promise.withResolvers()
  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)

    if (args[0] === 'srem') {
      monitorPromise.resolve()
    }
  })

  t.after(async () => {
    await cleanupCache(valkey)
    await monitor.disconnect()
    await valkey.disconnect()
    await monitorCollection.disconnect()
  })

  const handler = new CacheHandler({
    store: valkey,
    prefix: valkeyPrefix,
    logger
  })

  const key = `${valkeyPrefix}:key`
  await handler.set(key, 'value', { revalidate: 120, tags: ['first'] }, true)
  const cached = await handler.get(key, base64ValueMatcher, true)
  await handler.remove(key, true)
  await logsPromise.promise
  await monitorPromise.promise

  verifyValkeySequence(valkeyCalls, [
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, '', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, '', 'tags', 'first'), '240'],
    ['get', key],
    ['get', key],
    ['del', key],
    ['srem', keyFor(valkeyPrefix, '', 'tags', 'first'), key]
  ])

  deepStrictEqual(
    { ...cached, lastModified: 0 },
    {
      value: 'value',
      lastModified: 0,
      revalidate: 120,
      tags: ['first'],
      maxTTL: 86400
    }
  )

  deepStrictEqual(logs, [
    { msg: 'cache set', key, value: 'value' },
    { msg: 'cache get', key, value: undefined },
    { msg: 'cache remove', key, value: undefined }
  ])
})

test('can be used without the runtime - standalone mode', async t => {
  const logs = []
  const logsPromise = Promise.withResolvers()
  const logger = {
    trace: (obj, msg) => {
      logs.push({ msg, key: obj.key, value: obj.value })

      if (msg === 'cache remove') {
        logsPromise.resolve()
      }
    },
    error: (obj, msg) => { console.log('cache error', msg, obj) }
  }

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  const monitorCollection = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))

  await cleanupCache(valkey)
  const monitor = await monitorCollection.monitor()
  const valkeyCalls = []

  const monitorPromise = Promise.withResolvers()
  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)

    if (args[0] === 'srem') {
      monitorPromise.resolve()
    }
  })

  t.after(async () => {
    await cleanupCache(valkey)
    await monitor.disconnect()
    await valkey.disconnect()
    await monitorCollection.disconnect()
  })

  const handler = new CacheHandler({ standalone: true, store: valkey, prefix: valkeyPrefix, logger })
  const key = `${valkeyPrefix}:key`
  await handler.set(key, 'value', { revalidate: 120, tags: ['first'] })
  const cached = await handler.get(key)
  await handler.remove(key)
  await logsPromise.promise
  await monitorPromise.promise

  verifyValkeySequence(valkeyCalls, [
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, '', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, '', 'tags', 'first'), '240'],
    ['get', key],
    ['get', key],
    ['del', key],
    ['srem', keyFor(valkeyPrefix, '', 'tags', 'first'), key]
  ])

  deepStrictEqual(
    { ...cached, lastModified: 0 },
    {
      value: 'value',
      lastModified: 0,
      revalidate: 120,
      tags: ['first'],
      maxTTL: 86400
    }
  )

  deepStrictEqual(logs, [
    { msg: 'cache set', key, value: 'value' },
    { msg: 'cache get', key, value: undefined },
    { msg: 'cache remove', key, value: undefined }
  ])
})

test('should preserve Map identity for values like segmentData across the Valkey round trip', async t => {
  const logger = {
    trace: () => {},
    error: (obj, msg) => { console.log('cache error', msg, obj) }
  }

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  await cleanupCache(valkey)

  t.after(async () => {
    await cleanupCache(valkey)
    await valkey.disconnect()
  })

  const handler = new CacheHandler({ standalone: true, store: valkey, prefix: valkeyPrefix, logger })
  const key = `${valkeyPrefix}:segment-data`

  const segmentData = new Map([
    ['/foo', { rsc: Buffer.from('foo') }],
    ['/bar', { rsc: Buffer.from('bar') }]
  ])

  await handler.set(key, { html: 'content', segmentData }, { revalidate: 120, tags: ['first'] })
  const cached = await handler.get(key)

  ok(cached.value.segmentData instanceof Map)
  deepStrictEqual(Array.from(cached.value.segmentData.keys()), ['/foo', '/bar'])
  deepStrictEqual(cached.value.segmentData.get('/foo').rsc, Buffer.from('foo'))
  deepStrictEqual(cached.value.segmentData.get('/bar').rsc, Buffer.from('bar'))
  deepStrictEqual(cached.value.html, 'content')
})

test('should cache static pages with revalidate: false (force-static / SSG)', async t => {
  const logs = []
  const logsPromise = Promise.withResolvers()
  const logger = {
    trace: (obj, msg) => {
      logs.push({ msg, key: obj.key, value: obj.value })

      if (msg === 'cache get') {
        logsPromise.resolve()
      }
    },
    error: (obj, msg) => { console.log('cache error', msg, obj) }
  }

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))
  const monitorCollection = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))

  await cleanupCache(valkey)
  const monitor = await monitorCollection.monitor()
  const valkeyCalls = []

  const monitorPromise = Promise.withResolvers()
  monitor.on('monitor', (_, args) => {
    valkeyCalls.push(args)

    if (args[0] === 'get') {
      monitorPromise.resolve()
    }
  })

  t.after(async () => {
    await cleanupCache(valkey)
    await monitor.disconnect()
    await valkey.disconnect()
    await monitorCollection.disconnect()
  })

  const handler = new CacheHandler({ standalone: true, store: valkey, prefix: valkeyPrefix, logger })
  const key = `${valkeyPrefix}:static-page`

  // revalidate: false means "cache forever" in Next.js (SSG/force-static pages)
  await handler.set(key, 'static-content', { revalidate: false, tags: ['static-tag'] }, true)
  const cached = await handler.get(key, base64ValueMatcher, true)
  await logsPromise.promise
  await monitorPromise.promise

  // The key should be stored with maxTTL (86400) as the expiration
  verifyValkeySequence(valkeyCalls, [
    ['set', key, base64ValueMatcher, 'EX', '86400'],
    ['sadd', keyFor(valkeyPrefix, '', 'tags', 'static-tag'), key],
    ['expire', keyFor(valkeyPrefix, '', 'tags', 'static-tag'), '86400'],
    ['get', key]
  ])

  deepStrictEqual(
    { ...cached, lastModified: 0 },
    {
      value: 'static-content',
      lastModified: 0,
      revalidate: false,
      tags: ['static-tag'],
      maxTTL: 86400
    }
  )
})

test('should not cache when revalidate is 0 (SSR / no-cache)', async t => {
  const logger = {
    trace: () => {},
    error: (obj, msg) => { console.log('cache error', msg, obj) }
  }

  const valkey = new Redis(await getValkeyUrl(resolve(fixturesDir, configuration)))

  await cleanupCache(valkey)

  t.after(async () => {
    await cleanupCache(valkey)
    await valkey.disconnect()
  })

  const handler = new CacheHandler({ standalone: true, store: valkey, prefix: valkeyPrefix, logger })
  const key = `${valkeyPrefix}:ssr-page`

  // revalidate: 0 means "do not cache" (SSR)
  await handler.set(key, 'ssr-content', { revalidate: 0, tags: [] }, true)
  const cached = await handler.get(key, base64ValueMatcher, true)

  // Should not have been cached
  deepStrictEqual(cached, undefined)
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

  const cacheHit = metrics.find(m => m.name === 'next_cache_valkey_hit_count')
  const cacheMiss = metrics.find(m => m.name === 'next_cache_valkey_miss_count')

  deepStrictEqual(cacheHit.values[0].value, 1) // One for the page (second request)
  deepStrictEqual(cacheMiss.values[0].value, 2) // One for the page (first request), one for the internal fetch
})

test('should properly use the Valkey cache handler in development when using next.config.ts', async t => {
  const { url } = await prepareRuntimeWithBackend(t, configuration, false, false, false, async root => {
    await rename(resolve(root, 'services/frontend/next.config.mjs'), resolve(root, 'services/frontend/next.config.ts'))
  })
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
    notDeepStrictEqual(mo[1], version)
    deepStrictEqual(mo[2], time)
  }

  const key = new RegExp('^' + keyFor(valkeyPrefix, 'development', 'values'))

  const storedValues = verifyValkeySequence(valkeyCalls, [
    ['get', key],
    ['set', key, base64ValueMatcher, 'EX', '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'first'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'first'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'second'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'second'), '240'],
    ['sadd', keyFor(valkeyPrefix, 'development', 'tags', 'third'), key],
    ['expire', keyFor(valkeyPrefix, 'development', 'tags', 'third'), '240'],
    ['get', key]
  ])

  const {
    value: {
      kind,
      data: { body, status, url: cachedUrl },
      revalidate: revalidateNext
    },
    tags,
    revalidate: revalidatePlt,
    maxTTL,
    applicationId
  } = unpack(Buffer.from(storedValues[0], 'base64url'))

  deepStrictEqual(kind, 'FETCH')
  deepStrictEqual(body, Buffer.from(JSON.stringify({ time: parseInt(time) })).toString('base64'))
  deepStrictEqual(status, 200)
  deepStrictEqual(cachedUrl, 'http://backend.plt.local/time')
  deepStrictEqual(tags, ['first', 'second', 'third'])
  deepStrictEqual(revalidateNext, 120)
  deepStrictEqual(revalidatePlt, 120)
  deepStrictEqual(maxTTL, 86400 * 7)
  deepStrictEqual(applicationId, 'frontend')
})

test('should properly use the Valkey cache handler in production when using next.config.ts', async t => {
  const { url, root } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'], async root => {
    await rename(resolve(root, 'services/frontend/next.config.mjs'), resolve(root, 'services/frontend/next.config.ts'))
  })

  const nextPackageJson = JSON.parse(
    await readFile(resolve(root, 'services/frontend/node_modules/next/package.json'), 'utf-8')
  )
  const nextMajor = parse(nextPackageJson.version).major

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

  const pageKey = keyFor(
    valkeyPrefix,
    prefix,
    'values',
    getRouteCacheKey(nextPackageJson.version, 'APP_PAGE', '/page', '/index')
  )

  const fetchKey = new RegExp('^' + keyFor(valkeyPrefix, prefix, 'values'))
  const pageTagOperations = getTagOperations(prefix, getPageTags(nextMajor), pageKey, getPageTTL(nextMajor))

  let storedValues

  switch (nextMajor) {
    case 14:
      storedValues = verifyValkeySequence(valkeyCalls, [
        ['get', pageKey],
        ['get', fetchKey],
        ['set', fetchKey, base64ValueMatcher, 'EX', '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'first'), fetchKey],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'first'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'second'), fetchKey],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'second'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'third'), fetchKey],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'third'), '240'],
        ['get', fetchKey],
        ['set', pageKey, base64ValueMatcher, 'EX', getPageTTL(nextMajor)],
        ...pageTagOperations,
        ['get', pageKey]
      ])
      break
    default:
      storedValues = verifyValkeySequence(valkeyCalls, [
        ['get', pageKey],
        ['get', fetchKey],
        ['set', fetchKey, base64ValueMatcher, 'EX', '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'first'), fetchKey],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'first'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'second'), fetchKey],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'second'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'third'), fetchKey],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'third'), '240'],
        ['set', pageKey, base64ValueMatcher, 'EX', getPageTTL(nextMajor)],
        ...pageTagOperations,
        ['get', pageKey]
      ])
      break
  }

  {
    const {
      value: {
        kind,
        data: { body, status, url: cachedUrl },
        revalidate: revalidateNext
      },
      tags,
      revalidate: revalidatePlt,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[0], 'base64url'))

    deepStrictEqual(kind, 'FETCH')
    deepStrictEqual(body, Buffer.from(JSON.stringify({ time: parseInt(time) })).toString('base64'))
    deepStrictEqual(status, 200)
    deepStrictEqual(cachedUrl, 'http://backend.plt.local/time')
    deepStrictEqual(tags, ['first', 'second', 'third'])
    deepStrictEqual(revalidateNext, 120)
    deepStrictEqual(revalidatePlt, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }

  {
    const {
      value: { kind, html, headers },
      revalidate,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[1], 'base64url'))

    switch (nextMajor) {
      case 14:
        deepStrictEqual(kind, 'PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], 'first,second,third,_N_T_/layout,_N_T_/page,_N_T_/')
        break
      case 15:
        deepStrictEqual(kind, 'APP_PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], '_N_T_/layout,_N_T_/page,_N_T_/,first,second,third')
        break
      default:
        deepStrictEqual(kind, 'APP_PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], '_N_T_/layout,_N_T_/page,_N_T_/,_N_T_/index,first,second,third')
        break
    }

    ok(html.includes(`<div>Hello from v<!-- -->${version}<!-- --> t<!-- -->${time}</div>`))

    deepStrictEqual(revalidate, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }
})

test('should properly use the Valkey cache handler in standalone mode', async t => {
  const { url, root } = await prepareRuntimeWithBackend(t, configuration, true, false, ['frontend'], async root => {
    await updateFile(resolve(root, 'services/frontend/next.config.mjs'), contents => {
      return contents.replace('{}', '{ output: "standalone"}')
    })
  })

  const nextPackageJson = JSON.parse(
    await readFile(resolve(root, 'services/frontend/node_modules/next/package.json'), 'utf-8')
  )
  const nextMajor = parse(nextPackageJson.version).major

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

  const key = new RegExp('^' + keyFor(valkeyPrefix, prefix, '(values|tags)'))
  const pageKey = keyFor(
    valkeyPrefix,
    prefix,
    'values',
    getRouteCacheKey(nextPackageJson.version, 'APP_PAGE', '/page', '/index')
  )
  const pageTagOperations = getTagOperations(prefix, getPageTags(nextMajor), pageKey, getPageTTL(nextMajor))

  let storedValues

  switch (nextMajor) {
    case 14:
      storedValues = verifyValkeySequence(valkeyCalls, [
        ['get', key],
        ['get', key],
        ['set', key, base64ValueMatcher, 'EX', '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'first'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'first'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'second'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'second'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'third'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'third'), '240'],
        ['get', key],
        ['set', key, base64ValueMatcher, 'EX', getPageTTL(nextMajor)],
        ...pageTagOperations,
        ['get', key]
      ])
      break
    default:
      storedValues = verifyValkeySequence(valkeyCalls, [
        ['get', key],
        ['get', key],
        ['set', key, base64ValueMatcher, 'EX', '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'first'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'first'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'second'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'second'), '240'],
        ['sadd', keyFor(valkeyPrefix, prefix, 'tags', 'third'), key],
        ['expire', keyFor(valkeyPrefix, prefix, 'tags', 'third'), '240'],
        ['set', key, base64ValueMatcher, 'EX', getPageTTL(nextMajor)],
        ...pageTagOperations,
        ['get', key]
      ])
      break
  }

  {
    const {
      value: {
        kind,
        data: { body, status, url: cachedUrl },
        revalidate: revalidateNext
      },
      tags,
      revalidate: revalidatePlt,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[0], 'base64url'))

    deepStrictEqual(kind, 'FETCH')
    deepStrictEqual(body, Buffer.from(JSON.stringify({ time: parseInt(time) })).toString('base64'))
    deepStrictEqual(status, 200)
    deepStrictEqual(cachedUrl, 'http://backend.plt.local/time')
    deepStrictEqual(tags, ['first', 'second', 'third'])
    deepStrictEqual(revalidateNext, 120)
    deepStrictEqual(revalidatePlt, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }

  {
    const {
      value: { kind, html, headers },
      revalidate,
      maxTTL,
      applicationId
    } = unpack(Buffer.from(storedValues[1], 'base64url'))

    switch (nextMajor) {
      case 14:
        deepStrictEqual(kind, 'PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], 'first,second,third,_N_T_/layout,_N_T_/page,_N_T_/')
        break
      case 15:
        deepStrictEqual(kind, 'APP_PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], '_N_T_/layout,_N_T_/page,_N_T_/,first,second,third')
        break
      default:
        deepStrictEqual(kind, 'APP_PAGE')
        deepStrictEqual(headers['x-next-cache-tags'], '_N_T_/layout,_N_T_/page,_N_T_/,_N_T_/index,first,second,third')
        break
    }

    ok(html.includes(`<div>Hello from v<!-- -->${version}<!-- --> t<!-- -->${time}</div>`))

    deepStrictEqual(revalidate, 120)
    deepStrictEqual(maxTTL, 86400 * 7)
    deepStrictEqual(applicationId, 'frontend')
  }
})
