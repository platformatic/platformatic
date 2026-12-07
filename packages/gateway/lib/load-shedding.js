import { ensureLoggableError, loadModule } from '@platformatic/foundation'
import { getApplicationsHealth } from '@platformatic/globals'
import { STATUS_CODES } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { InvalidLoadSheddingClassifierError } from './errors.js'

// Prioritized load shedding: when the workers of an application are busy, the requests
// with a low priority are rejected before they reach it, so that the remaining capacity
// is left to the ones which matter the most.
//
// How busy an application is comes from the runtime, which publishes the event loop
// utilization of the workers of each application in memory shared with all the workers
// (see "applicationsHealth" in @platformatic/globals): reading it is synchronous, so it
// is done for each request. A request is classified by a user-provided function, and each
// priority is shed above its own utilization threshold. There is deliberately no queue: an
// application cannot give back a request it has already received and its event loop
// processes them in arrival order, so admission is the only point where priorities can be
// applied, and a queued page render is likely to be delivered to a client which has left.
//
// Everything fails open: without fresh data, with an unknown priority or with a classifier
// which throws, the request is proxied.

function isWebSocketUpgrade (request) {
  return typeof request.headers.upgrade === 'string' && request.headers.upgrade.toLowerCase() === 'websocket'
}

async function loadClassifier (root, path) {
  const require = createRequire(import.meta.filename)
  const module = await loadModule(require, resolve(root, path))

  for (const candidate of [module, module?.classify, module?.default]) {
    if (typeof candidate === 'function') {
      return candidate
    }
  }

  throw new InvalidLoadSheddingClassifierError(path)
}

export async function createLoadShedding ({ config, root, logger, metrics }) {
  if (!config || config.enabled === false) {
    return null
  }

  const applicationsHealth = getApplicationsHealth({ throwOnMissing: false })
  if (!applicationsHealth) {
    logger.warn(
      'Load shedding is configured but the gateway is not running in a runtime which shares the health of the applications. It will be disabled.'
    )
    return null
  }

  const classify = await loadClassifier(root, config.classifier)
  const statusCode = config.statusCode ?? 503
  const retryAfter = config.retryAfter ?? 10
  const maxAge = config.maxAge ?? 5000

  const thresholds = new Map()
  let lowestThreshold = Infinity
  for (const [priority, { maxELU }] of Object.entries(config.priorities)) {
    thresholds.set(priority, maxELU)
    lowestThreshold = Math.min(lowestThreshold, maxELU)
  }

  const payload = JSON.stringify({
    statusCode,
    code: 'PLT_GATEWAY_LOAD_SHED',
    error: STATUS_CODES[statusCode] ?? 'Load Shed',
    message: 'The application is busy, retry later.'
  })

  // Returns the preHandler hook of the routes proxying to the application
  async function createPreHandler (application) {
    const readHealth = await applicationsHealth.getReader(application.id)

    function decide (request, reply, done, elu, priority) {
      const threshold = typeof priority === 'string' ? thresholds.get(priority) : undefined

      if (threshold === undefined || elu <= threshold) {
        done()
        return
      }

      metrics?.loadSheddingShed?.inc({ application: application.id, priority })
      request.log.debug({ application: application.id, priority, elu, threshold }, 'request shed')

      // The reply is sent here, so the hook does not continue
      if (retryAfter > 0) {
        reply.header('retry-after', retryAfter)
      }
      reply.code(statusCode).header('cache-control', 'no-store').type('application/json').send(payload)
    }

    function failOpen (request, done, error) {
      request.log.warn({ err: ensureLoggableError(error) }, 'the load shedding classifier failed, proxying the request')
      done()
    }

    return function loadSheddingPreHandler (request, reply, done) {
      const health = readHealth(maxAge)

      // No (fresh) data, no workers or nothing busy enough for the lowest priority to be shed:
      // the classifier, which might be costly, only runs when the application is under load.
      if (health === null || health.workers === 0 || health.elu <= lowestThreshold || isWebSocketUpgrade(request)) {
        done()
        return
      }

      let priority
      try {
        priority = classify(request)
      } catch (error) {
        failOpen(request, done, error)
        return
      }

      if (typeof priority?.then === 'function') {
        priority.then(
          resolved => decide(request, reply, done, health.elu, resolved),
          error => failOpen(request, done, error)
        )
        return
      }

      decide(request, reply, done, health.elu, priority)
    }
  }

  return { createPreHandler }
}
