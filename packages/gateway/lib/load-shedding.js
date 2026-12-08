import { ensureLoggableError, loadModule } from '@platformatic/foundation'
import { getApplicationsHealth } from '@platformatic/globals'
import { STATUS_CODES } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { InvalidLoadSheddingClassifierError } from './errors.js'

// Prioritized load shedding: when the workers of an application are busy, the requests
// with a low priority are held back before they reach it, so that the remaining capacity
// is left to the ones which matter the most.
//
// How busy an application is comes from the runtime, which publishes the event loop
// utilization of the workers of each application in memory shared with all the workers
// (see "applicationsHealth" in @platformatic/globals): reading it is synchronous, so it
// is done for each request. A request is classified by a user-provided function, and each
// priority is limited above its own utilization threshold.
//
// An application cannot give back a request it has already received and its event loop
// processes them in arrival order, so admission is the only point where priorities can be
// applied. While a priority is limited, at most "concurrency" of its requests are in flight
// to the application and the others wait for one of those to complete, for up to "maxWait"
// milliseconds, before being rejected. The limit is on the requests in flight rather than
// on their rate because it follows the application: the slower it gets, the fewer requests
// it is sent. With the defaults (no concurrency, no wait) the priority is simply rejected.
//
// Everything fails open: without fresh data, with an unknown priority or with a classifier
// which throws, the request is proxied.

const kWaiting = 0
const kAdmitted = 1
const kDone = 2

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

  const priorities = Object.entries(config.priorities).map(([name, priority]) => {
    return {
      name,
      maxELU: priority.maxELU,
      concurrency: priority.concurrency ?? 0,
      maxWait: priority.maxWait ?? 0,
      maxQueue: priority.maxQueue ?? 1024
    }
  })
  const lowestThreshold = Math.min(...priorities.map(priority => priority.maxELU))

  const payload = JSON.stringify({
    statusCode,
    code: 'PLT_GATEWAY_LOAD_SHED',
    error: STATUS_CODES[statusCode] ?? 'Load Shed',
    message: 'The application is busy, retry later.'
  })

  // The limiters of all the applications, to reject the waiting requests when closing
  const limiters = new Set()

  // Returns the mean utilization of the workers of an application, or -1 when it is not
  // known, which is never above a threshold
  function currentELU (readHealth) {
    const health = readHealth(maxAge)
    return health === null || health.workers === 0 ? -1 : health.elu
  }

  function reject (application, priority, request, reply) {
    metrics?.loadSheddingShed?.inc({ application: application.id, priority })
    request.log.debug({ application: application.id, priority }, 'request shed')

    if (retryAfter > 0) {
      reply.header('retry-after', retryAfter)
    }
    reply.code(statusCode).header('cache-control', 'no-store').type('application/json').send(payload)
  }

  // Limits the requests of a priority which are in flight to an application while that is busy
  function createLimiter (application, readHealth, { name, maxELU, concurrency, maxWait, maxQueue }) {
    const waiting = new Set()
    let active = 0

    function admit (entry) {
      entry.state = kAdmitted
      active++
      entry.done()
    }

    function admitNext () {
      const [entry] = waiting
      waiting.delete(entry)
      clearTimeout(entry.timer)
      admit(entry)
    }

    function expire (entry) {
      waiting.delete(entry)
      clearTimeout(entry.timer)
      entry.state = kDone
      reject(application, name, entry.request, entry.reply)
    }

    // Runs once per limited request, when its response is complete or its client is gone
    function onClose (entry) {
      if (entry.state === kWaiting) {
        // The client left while waiting: the request is dropped without being proxied
        waiting.delete(entry)
        clearTimeout(entry.timer)
        entry.state = kDone
        return
      }

      if (entry.state !== kAdmitted) {
        return
      }

      entry.state = kDone
      active--

      if (currentELU(readHealth) > maxELU) {
        for (let free = concurrency - active; free > 0 && waiting.size > 0; free--) {
          admitNext()
        }

        return
      }

      // The application is not busy anymore, so new requests are not limited: the waiting
      // ones are still released gradually, two for each one which completes, rather than
      // all at once, which could make the application busy again right away.
      for (let i = 0; i < 2 && waiting.size > 0; i++) {
        admitNext()
      }
    }

    function enter (request, reply, done) {
      // The client left while the request was being classified: its response will never
      // be closed again, so admitting it would occupy a slot forever
      if (reply.raw.destroyed) {
        return
      }

      if (concurrency === 0 || (active >= concurrency && (maxWait === 0 || waiting.size >= maxQueue))) {
        reject(application, name, request, reply)
        return
      }

      const entry = { state: kWaiting, request, reply, done, timer: null }
      reply.raw.once('close', onClose.bind(null, entry))

      if (active < concurrency) {
        admit(entry)
        return
      }

      // A request only waits behind one which is in flight, whose completion admits it:
      // the timer and the client leaving are the only other ways out of the queue.
      metrics?.loadSheddingQueued?.inc({ application: application.id, priority: name })
      entry.timer = setTimeout(expire, maxWait, entry)
      waiting.add(entry)
    }

    function close () {
      for (const entry of waiting) {
        expire(entry)
      }
    }

    return { maxELU, enter, close }
  }

  // Returns the preHandler hook of the routes proxying to the application
  async function createPreHandler (application) {
    const readHealth = await applicationsHealth.getReader(application.id)
    const applicationLimiters = new Map()

    for (const priority of priorities) {
      const limiter = createLimiter(application, readHealth, priority)
      applicationLimiters.set(priority.name, limiter)
      limiters.add(limiter)
    }

    function decide (request, reply, done, elu, priority) {
      const limiter = typeof priority === 'string' ? applicationLimiters.get(priority) : undefined

      if (limiter === undefined || elu <= limiter.maxELU) {
        done()
        return
      }

      // Either the hook continues, now or after waiting, or the reply is sent
      limiter.enter(request, reply, done)
    }

    function failOpen (request, done, error) {
      request.log.warn({ err: ensureLoggableError(error) }, 'the load shedding classifier failed, proxying the request')
      done()
    }

    return function loadSheddingPreHandler (request, reply, done) {
      const elu = currentELU(readHealth)

      // No (fresh) data, no workers or nothing busy enough for the lowest priority to be limited:
      // the classifier, which might be costly, only runs when the application is under load.
      if (elu <= lowestThreshold || isWebSocketUpgrade(request)) {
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
          resolved => decide(request, reply, done, elu, resolved),
          error => failOpen(request, done, error)
        )
        return
      }

      decide(request, reply, done, elu, priority)
    }
  }

  // Rejects the requests which are waiting, so that they do not hold the server open
  function close () {
    for (const limiter of limiters) {
      limiter.close()
    }
  }

  return { createPreHandler, close }
}
