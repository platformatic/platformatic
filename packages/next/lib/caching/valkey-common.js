import { buildPinoFormatters, buildPinoTimestamp, setPinoLogKeys } from '@platformatic/foundation'
import {
  getApplicationId,
  getConfig,
  getEvents,
  getLogLevel,
  getRoot,
  getValkeyClients,
  getWorkerId,
  isBuilding,
  updateGlobals
} from '@platformatic/globals'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pino } from 'pino'

// commonjs require is superior because it allows lazy loading
const require = createRequire(import.meta.url)

let Redis
let msgpack

// The MessagePack extension type used to serialize Map instances ('M')
export const MAP_EXTENSION_TYPE = 0x4d

updateGlobals({ valkeyClients: new Map() })

export function keyFor (prefix, subprefix, section, key) {
  let result = prefix?.length ? prefix + ':' : ''

  result += 'cache:next'

  if (subprefix?.length) {
    result += ':' + subprefix
  }

  if (section?.length) {
    result += ':' + section
  }

  if (key?.length) {
    result += ':' + Buffer.from(key).toString('base64url')
  }

  return result
}

export function ensureRedis () {
  if (!Redis) {
    Redis = require('iovalkey').Redis
  }
}

export function ensureMsgpack () {
  if (!msgpack) {
    // Without mapExtension a Map and a plain object are both written as a native MessagePack map,
    // and a Map with only string keys is decoded as a plain object. Writing Maps as an extension
    // keeps them distinguishable on the wire, preserving Map identity round-trip.
    msgpack = require('msgpack5')({ mapExtension: MAP_EXTENSION_TYPE })
  }
}

export function getConnection (url) {
  const valkeyClients = getValkeyClients()
  let client = valkeyClients.get(url)

  if (!client) {
    client = new Redis(url, { enableAutoPipelining: true, maxRetriesPerRequest: 3, })
    valkeyClients.set(url, client)

    const events = getEvents()
    events.on('plt:next:close', () => {
      client.disconnect(false)
    })
  }

  return client
}

export function createPlatformaticLogger () {
  const config = getConfig()
  const loggerConfig = config.logger

  const pinoOptions = {
    ...loggerConfig,
    level: getLogLevel({ throwOnMissing: false }) ?? loggerConfig?.level ?? 'info'
  }
  if (pinoOptions.formatters) {
    pinoOptions.formatters = buildPinoFormatters(pinoOptions.formatters)
  }
  if (pinoOptions.timestamp || pinoOptions.timestampKey !== undefined) {
    pinoOptions.timestamp = buildPinoTimestamp(pinoOptions.timestamp, pinoOptions.timestampKey)
  }
  setPinoLogKeys(pinoOptions)

  const applicationId = getApplicationId()
  if (applicationId) {
    pinoOptions.name = `cache:${applicationId}`
  }

  if (pinoOptions.base !== null) {
    pinoOptions.base = {
      ...(pinoOptions.base ?? {}),
      pid: process.pid,
      hostname: hostname(),
      worker: getWorkerId()
    }
  } else if (pinoOptions.base === null) {
    pinoOptions.base = undefined
  }

  return pino(pinoOptions)
}

// The subprefix is the build ID. During a build it is null until Next.js writes the ID,
// so that nothing is stored under a subprefix the application will never read.
export function getPlatformaticSubprefix () {
  const buildIdPath = resolve(fileURLToPath(getRoot()), '.next/BUILD_ID')

  if (existsSync(buildIdPath)) {
    return readFileSync(buildIdPath, 'utf-8').trim()
  }

  return isBuilding({ throwOnMissing: false }) ? null : 'development'
}

// Maps each "use cache" function ID to the file defining it, relative to the application.
export async function loadCacheFunctionsFiles () {
  const nextDir = resolve(fileURLToPath(getRoot()), '.next')
  const files = new Map()

  const [manifest, serverFiles] = await Promise.all([
    readJSON(resolve(nextDir, 'server/server-reference-manifest.json')),
    readJSON(resolve(nextDir, 'required-server-files.json'))
  ])

  if (!manifest || !serverFiles) {
    return files
  }

  // Turbopack reports files relative to the workspace root, which can contain the application
  const appPrefix = serverFiles.relativeAppDir ? serverFiles.relativeAppDir + '/' : ''

  for (const [id, { filename }] of Object.entries(manifest.node ?? {})) {
    if (filename) {
      files.set(id, filename.startsWith(appPrefix) ? filename.slice(appPrefix.length) : filename)
    }
  }

  return files
}

// Returns null when the file does not exist, like in development.
async function readJSON (path) {
  try {
    return JSON.parse(await readFile(path, 'utf-8'))
  } catch (e) {
    if (e.code === 'ENOENT') {
      return null
    }
    throw e
  }
}

// The cache key is the React-encoded list of the function ID, its arguments and other parts.
// The ID, a 42 characters hexadecimal string, is the first one of its kind in the key.
export function getCacheFunctionId (cacheKey) {
  return cacheKey.match(/"([0-9a-f]{42})"/)?.[1]
}

// How long an entry is usable, in seconds. Past its revalidate time, Next.js serves it as stale
// while it regenerates it, until its expire time. Without one, keep the entry as long again
// after revalidate, as the HTTP cache does.
export function getEntryLifetime (revalidate, expire, maxTTL) {
  if (typeof expire === 'number') {
    return expire
  }

  // false means "cache forever" in Next.js
  if (expire === false || revalidate === false) {
    return maxTTL
  }

  return revalidate * 2
}

export function getPlatformaticMeta () {
  return {
    applicationId: getApplicationId(),
    workerId: getWorkerId()
  }
}

export function serialize (data) {
  return msgpack.encode(data).toString('base64url')
}

export function deserialize (data) {
  return msgpack.decode(Buffer.from(data, 'base64url'))
}
