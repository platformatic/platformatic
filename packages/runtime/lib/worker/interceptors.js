import { getGlobalDispatcherFromKnownUndiciSymbols, mirrorGlobalDispatcherForBuiltinFetch } from '@platformatic/foundation'
import {
  getInterceptors,
  getLogger,
  getOnHttpCacheHit,
  getOnHttpCacheMiss,
  getOnHttpCacheRequest
} from '@platformatic/globals'
import { createTelemetryThreadInterceptorHooks } from '@platformatic/tracing'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { workerData } from 'node:worker_threads'
import { Agent, Client, Pool, setGlobalDispatcher } from 'undici'
import { createInterceptor } from 'undici-thread-interceptor'
import { createTargetPermissionHook } from '../policies.js'
import { createTargetSelector } from '../routing.js'
import { RemoteCacheStore, httpCacheInterceptor } from './http-cache.js'

const kPlatformaticGlobalDispatcher = Symbol.for('platformatic.undici.globalDispatcher')

let composeRuntimeDispatcher

export function markAsPlatformaticDispatcher (dispatcher) {
  Object.defineProperty(dispatcher, kPlatformaticGlobalDispatcher, {
    value: true,
    enumerable: false,
    configurable: true
  })
}

export function refreshGlobalDispatcher () {
  if (!composeRuntimeDispatcher) {
    return false
  }

  const dispatcher = getGlobalDispatcherFromKnownUndiciSymbols()
  if (!dispatcher || dispatcher[kPlatformaticGlobalDispatcher]) {
    return false
  }

  composeRuntimeDispatcher(dispatcher)
  return true
}

export async function setDispatcher (runtimeConfig) {
  // Only the gateway traces its proxy calls itself. Service and DB still need the mesh hooks for fetch,
  // even though they skip the Node telemetry preload and create their own incoming request spans.
  const hasTracingHooks = runtimeConfig.tracing && workerData.applicationConfig?.type !== '@platformatic/gateway'
  const tracingHooks = hasTracingHooks ? createTelemetryThreadInterceptorHooks() : {}
  const threadDispatcher = createThreadInterceptor(runtimeConfig, tracingHooks)
  const threadInterceptor = threadDispatcher

  await threadDispatcher.ready

  let cacheInterceptor = null
  if (runtimeConfig.httpCache) {
    cacheInterceptor = createHttpCacheInterceptor(runtimeConfig)
  }

  let userInterceptors = []

  if (Array.isArray(runtimeConfig.undici?.interceptors)) {
    const _require = createRequire(join(workerData.dirname, 'package.json'))
    userInterceptors = await loadInterceptors(_require, runtimeConfig.undici.interceptors)
  }

  const dispatcherOpts = await getDispatcherOpts(runtimeConfig.undici)

  function installDispatcher (baseDispatcher) {
    const dispatcher = baseDispatcher.compose(
      [threadInterceptor, ...userInterceptors, cacheInterceptor].filter(Boolean)
    )

    installGlobalDispatcher(dispatcher)
    return dispatcher
  }

  composeRuntimeDispatcher = installDispatcher
  installDispatcher(new Agent(dispatcherOpts))

  return {
    threadDispatcher: {
      interceptor: threadDispatcher,
      server: null
    }
  }
}

export function installGlobalDispatcher (dispatcher) {
  markAsPlatformaticDispatcher(dispatcher)
  setGlobalDispatcher(dispatcher)
  mirrorGlobalDispatcherForBuiltinFetch(
    dispatcher,
    globalThis[Symbol.for('undici.globalDispatcher.1')]
  )
}

export async function updateUndiciInterceptors (undiciConfig) {
  const updatableInterceptors = getInterceptors()
  if (!updatableInterceptors) return

  if (Array.isArray(undiciConfig?.interceptors)) {
    for (const interceptorConfig of undiciConfig.interceptors) {
      const { module, options } = interceptorConfig

      const interceptorCtx = updatableInterceptors[module]
      if (!interceptorCtx) continue

      const { createInterceptor, updateInterceptor } = interceptorCtx
      updateInterceptor(createInterceptor(options))
    }
  } else {
    for (const key of ['Agent', 'Pool', 'Client']) {
      const interceptorConfigs = undiciConfig.interceptors[key]
      if (!interceptorConfigs) continue

      for (const interceptorConfig of interceptorConfigs) {
        const { module, options } = interceptorConfig

        const interceptorCtx = updatableInterceptors[key][module]
        if (!interceptorCtx) continue

        const { createInterceptor, updateInterceptor } = interceptorCtx
        updateInterceptor(createInterceptor(options))
      }
    }
  }
}

function createUpdatableInterceptor (originInterceptor) {
  let originalDispatcher = null
  let originalDispatch = null

  function updatableInterceptor (dispatch) {
    originalDispatch = dispatch
    originalDispatcher = originInterceptor(dispatch)

    return function dispatcher (opts, handler) {
      return originalDispatcher(opts, handler)
    }
  }

  function updateInterceptor (newInterceptor) {
    originalDispatcher = newInterceptor(originalDispatch)
  }

  return { updatableInterceptor, updateInterceptor }
}

async function loadInterceptors (_require, interceptorsConfigs, key) {
  return Promise.all(
    interceptorsConfigs.map(async interceptorConfig => {
      return loadInterceptor(_require, interceptorConfig, key)
    })
  )
}

async function loadInterceptor (_require, interceptorConfig, key) {
  const updatableInterceptors = getInterceptors()

  const { module, options } = interceptorConfig

  const url = pathToFileURL(_require.resolve(module))
  const createInterceptor = (await import(url)).default
  const interceptor = await createInterceptor(options)

  const { updatableInterceptor, updateInterceptor } = createUpdatableInterceptor(interceptor)

  const interceptorCtx = { createInterceptor, updateInterceptor }

  if (key !== undefined) {
    if (!updatableInterceptors[key]) {
      updatableInterceptors[key] = {}
    }
    updatableInterceptors[key][module] = interceptorCtx
  } else {
    updatableInterceptors[module] = interceptorCtx
  }

  return updatableInterceptor
}

async function getDispatcherOpts (undiciConfig) {
  const dispatcherOpts = { ...undiciConfig }

  const interceptorsConfigs = undiciConfig?.interceptors
  if (!interceptorsConfigs || Array.isArray(interceptorsConfigs)) {
    return dispatcherOpts
  }

  const _require = createRequire(join(workerData.dirname, 'package.json'))

  const clientInterceptors = []
  const poolInterceptors = []

  for (const key of ['Agent', 'Pool', 'Client']) {
    const interceptorConfig = undiciConfig.interceptors[key]
    if (!interceptorConfig) continue

    const interceptors = await loadInterceptors(_require, interceptorConfig, key)
    if (key === 'Agent') {
      clientInterceptors.push(...interceptors)
      poolInterceptors.push(...interceptors)
    }
    if (key === 'Pool') {
      poolInterceptors.push(...interceptors)
    }
    if (key === 'Client') {
      clientInterceptors.push(...interceptors)
    }
  }

  dispatcherOpts.factory = (origin, opts) => {
    return opts && opts.connections === 1
      ? new Client(origin, opts).compose(clientInterceptors)
      : new Pool(origin, opts).compose(poolInterceptors)
  }

  return dispatcherOpts
}

function createThreadInterceptor (runtimeConfig, tracingHooks) {
  const threadDispatcher = createInterceptor({
    meshId: workerData.meshId,
    domain: '.plt.local',
    connectTimeout: runtimeConfig.applicationTimeout,
    bootstrapTimeout: runtimeConfig.applicationTimeout,
    allowTarget: createTargetPermissionHook({
      ...runtimeConfig,
      applicationId: workerData.applicationConfig.id
    }),
    selectTarget: createTargetSelector(runtimeConfig.loadBalancing),
    ...tracingHooks
  })
  return threadDispatcher
}

function parseOrigins (origins) {
  if (!origins) return undefined

  return origins.map(origin => {
    // Check if the origin is a regex pattern (starts and ends with /)
    if (origin.startsWith('/') && origin.lastIndexOf('/') > 0) {
      const lastSlash = origin.lastIndexOf('/')
      const pattern = origin.slice(1, lastSlash)
      const flags = origin.slice(lastSlash + 1)
      return new RegExp(pattern, flags)
    }
    return origin
  })
}

function createHttpCacheInterceptor (runtimeConfig) {
  const httpCache = runtimeConfig.httpCache

  const cacheInterceptor = httpCacheInterceptor({
    store: new RemoteCacheStore({
      onRequest: opts => {
        const onHttpCacheRequest = getOnHttpCacheRequest({ throwOnMissing: false })
        if (onHttpCacheRequest) {
          onHttpCacheRequest(opts)
        }
      },
      onCacheHit: opts => {
        const onHttpCacheHit = getOnHttpCacheHit({ throwOnMissing: false })
        if (onHttpCacheHit) {
          onHttpCacheHit(opts)
        }
      },
      onCacheMiss: opts => {
        const onHttpCacheMiss = getOnHttpCacheMiss({ throwOnMissing: false })
        if (onHttpCacheMiss) {
          onHttpCacheMiss(opts)
        }
      },
      logger: getLogger()
    }),
    methods: httpCache.methods ?? ['GET', 'HEAD'],
    origins: parseOrigins(httpCache.origins),
    cacheByDefault: httpCache.cacheByDefault,
    type: httpCache.type,
    logger: getLogger()
  })
  return cacheInterceptor
}
