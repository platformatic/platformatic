import { readMemory } from './memory.js'
import { PredictiveApplicationScaler } from './predictive-scaling.js'
import { kWorkerStartTime, kWorkerStatus } from './worker/symbols.js'

// Bump on any change to the shape returned by getDiagnostics().
export const DIAGNOSTICS_VERSION = 1
const MIN_FREE_MEMORY = 100 * 1024 * 1024
const MEMORY_RELEASE_TIME_MS = 20000

export class PredictiveWorkersScaler {
  #runtime
  #config
  #appConfigs = new Map()
  #appScalers = new Map()
  #processTimer
  #started = false
  #isProcessing = false
  #maxTotalWorkers
  #maxTotalMemory
  #lastWorkerExitTime = -Infinity
  #onHealthMetrics
  #onWorkerStarted
  #onWorkerExited
  #onWorkersUpdated

  constructor (runtime, config) {
    this.#runtime = runtime
    this.#config = config
    this.#processTimer = null
    this.#maxTotalWorkers = config.total
    this.#maxTotalMemory = config.maxMemory

    this.#onHealthMetrics = this.#handleHealthMetrics.bind(this)
    this.#onWorkerStarted = this.#handleWorkerStarted.bind(this)
    this.#onWorkerExited = this.#handleWorkerExited.bind(this)
    this.#onWorkersUpdated = this.#handleWorkersUpdated.bind(this)
  }

  async start () {
    const { total } = await readMemory()
    this.#maxTotalMemory ??= Math.min(total * 0.9, total - MIN_FREE_MEMORY)

    this.#runtime.on('application:worker:health:metrics', this.#onHealthMetrics)
    this.#runtime.on('application:worker:started', this.#onWorkerStarted)
    this.#runtime.on('application:worker:exited', this.#onWorkerExited)
    this.#runtime.on('application:resources:workers:updated', this.#onWorkersUpdated)

    // Initial workers start before the scaler subscribes. Read their lifetimes
    // from the runtime instead of inferring them from the first metric event.
    const workers = await this.#getLiveWorkers()
    for (const [id, { application, raw }] of workers) {
      if (
        raw[kWorkerStatus] !== 'started' &&
        raw[kWorkerStatus] !== 'stopping'
      ) continue

      const startTime = raw[kWorkerStartTime]
      // A worker stopped before completing startup has no running lifetime.
      if (startTime === undefined) continue

      const applicationScaler = this.#appScalers.get(application)
      applicationScaler?.addWorker(id, startTime)
    }

    this.#started = true

    this.#processTimer = setInterval(
      () => this.#process(),
      this.#config.processIntervalMs
    ).unref()
  }

  stop () {
    this.#started = false
    clearInterval(this.#processTimer)

    this.#runtime.off('application:worker:health:metrics', this.#onHealthMetrics)
    this.#runtime.off('application:worker:started', this.#onWorkerStarted)
    this.#runtime.off('application:worker:exited', this.#onWorkerExited)
    this.#runtime.off('application:resources:workers:updated', this.#onWorkersUpdated)
  }

  async add (application) {
    const appId = application.id

    if (application.workers.dynamic === false) {
      this.#runtime.logger.warn(
        `The "${appId}" application cannot be scaled because it has a fixed number of workers (${application.workers.static}).`
      )
      this.remove(appId)
      return
    }

    const { minimum, maximum, priority = 0 } = application.workers
    const scalerConfig = this.#buildApplicationScalerConfig(application.workers)
    const applicationScaler = new PredictiveApplicationScaler(scalerConfig)
    this.#appConfigs.set(appId, { minimum, maximum, priority })
    this.#appScalers.set(appId, applicationScaler)
  }

  #buildApplicationScalerConfig (workersConfig) {
    const config = this.#config
    const holtConfig = {
      alphaUp: config.alphaUp,
      alphaDown: config.alphaDown,
      betaUp: config.betaUp,
      betaDown: config.betaDown
    }

    const metrics = {
      elu: {
        threshold: workersConfig.eluThreshold,
        redistributionMs: config.redistributionMs,
        maxValue: 1,
        saturationZone: 0.02,
        ...holtConfig
      }
    }

    let heapThreshold = null
    if (workersConfig.heapThresholdMb != null) {
      heapThreshold = workersConfig.heapThresholdMb * 1024 * 1024
    }

    metrics.heap = {
      threshold: heapThreshold,
      redistributionMs: config.redistributionMs,
      ...holtConfig
    }

    return {
      // The runtime starts the application with "static" workers.
      initial: workersConfig.static,
      minimum: workersConfig.minimum,
      maximum: workersConfig.maximum,
      cooldowns: config.cooldowns,
      metrics
    }
  }

  remove (appId) {
    this.#appConfigs.delete(appId)
    this.#appScalers.delete(appId)
  }

  // Read-only views for diagnostics, built on request.
  getDiagnostics () {
    return {
      version: DIAGNOSTICS_VERSION,
      now: Date.now(),
      processIntervalMs: this.#config.processIntervalMs,
      maxTotalWorkers: this.#maxTotalWorkers,
      memoryLimit: this.#maxTotalMemory,
      applications: [...this.#appScalers].map(([id, appScaler]) => ({ id, ...appScaler.getDiagnostics() }))
    }
  }

  #handleWorkersUpdated ({ application, workers }) {
    this.#appScalers.get(application)?.syncWorkersCount(workers)
  }

  #handleHealthMetrics ({ id, application, currentHealth }) {
    try {
      const applicationScaler = this.#appScalers.get(application)
      if (!applicationScaler || !currentHealth) return

      const now = Date.now()
      applicationScaler.addSample('elu', id, now, currentHealth.elu)

      if (currentHealth.heapUsed !== undefined) {
        applicationScaler.addSample('heap', id, now, currentHealth.heapUsed)
      }
    } catch (err) {
      this.#runtime.logger.error({ err }, 'Failed to handle health metrics')
    }
  }

  #handleWorkerStarted ({ application, worker }) {
    try {
      const applicationScaler = this.#appScalers.get(application)
      if (!applicationScaler) return

      const workerId = `${application}:${worker}`
      applicationScaler.addWorker(workerId, Date.now())
    } catch (err) {
      this.#runtime.logger.error({ err }, 'Failed to handle worker started')
    }
  }

  #handleWorkerExited ({ application, worker }) {
    this.#lastWorkerExitTime = Date.now()

    try {
      const applicationScaler = this.#appScalers.get(application)
      if (!applicationScaler) return

      const workerId = `${application}:${worker}`
      applicationScaler.removeWorker(workerId, Date.now())
    } catch (err) {
      this.#runtime.logger.error({ err }, 'Failed to handle worker exited')
    }
  }

  async #process () {
    if (this.#isProcessing) return
    this.#isProcessing = true

    try {
      await this.#processApplications()
    } catch (err) {
      this.#runtime.logger.error({ err }, 'Failed to process dynamic workers scaling')
    } finally {
      this.#isProcessing = false
    }
  }

  async #processApplications () {
    let workersCountByAppId = await this.#getWorkerCounts()
    if (!this.#started) return

    workersCountByAppId = await this.#applyCorrections(workersCountByAppId)
    if (!this.#started) return

    const apps = this.#getScalingTargets(workersCountByAppId)

    let totalWorkersCount = 0
    const scaleDownApps = []
    const scaleUpApps = []

    for (const app of apps) {
      totalWorkersCount += Math.min(app.workersCount, app.target)

      if (app.target < app.workersCount) {
        scaleDownApps.push(app)
      }
      if (app.target > app.workersCount) {
        scaleUpApps.push(app)
      }
    }

    await this.#applyScaleDowns(scaleDownApps)
    if (!this.#started || scaleUpApps.length === 0) return

    const availableWorkersCount = this.#maxTotalWorkers - totalWorkersCount
    if (availableWorkersCount <= 0) {
      let totalDesiredWorkers = totalWorkersCount
      const scaleUpRequests = []
      for (const { appId, target, workersCount } of scaleUpApps) {
        totalDesiredWorkers += target - workersCount
        scaleUpRequests.push(`"${appId}": ${workersCount} -> ${target}`)
      }
      this.#runtime.logger.warn(
        `The maximum number of workers "${this.#maxTotalWorkers}" has been reached. ` +
        `Applications requesting scale-up: ${scaleUpRequests.join(', ')}. Total desired workers: ${totalDesiredWorkers}.`
      )
    }

    const availableMemory = await this.#getAvailableMemory()
    if (!this.#started) return

    const scaleUpCandidate = this.#getScaleUpCandidate(scaleUpApps, availableMemory)
    if (scaleUpCandidate === null) return

    const { target, workersCount, estimatedWorkerMemory } = scaleUpCandidate
    const hasEnoughMemory = estimatedWorkerMemory <= availableMemory

    let scaleUpCount = 0
    if (hasEnoughMemory) {
      scaleUpCount = Math.min(
        target - workersCount,
        this.#config.maxScaleUpStep,
        Math.floor(availableMemory / estimatedWorkerMemory)
      )
    }

    if (scaleUpCount > 0 && availableWorkersCount > 0) {
      await this.#applyScaleUp(scaleUpCandidate, Math.min(scaleUpCount, availableWorkersCount))
      return
    }

    // If some workers were just stopped, the next cycle checks if that was enough
    if (scaleDownApps.length > 0) return

    const lowerPriorityScaleDowns = this.#getLowerPriorityScaleDowns(
      apps,
      scaleUpCandidate,
      scaleUpCount
    )
    await this.#applyScaleDowns(lowerPriorityScaleDowns)
  }

  // Starts the missing workers of the applications below their minimum.
  // Returns the corrected numbers of workers.
  async #applyCorrections (workersCountByAppId) {
    const updates = []
    const correctedWorkersCountByAppId = { ...workersCountByAppId }

    for (const [appId, { minimum }] of this.#appConfigs) {
      if (workersCountByAppId[appId] < minimum) {
        updates.push({ application: appId, workers: minimum })
        correctedWorkersCountByAppId[appId] = minimum
      }
    }
    if (updates.length === 0) return correctedWorkersCountByAppId

    try {
      await this.#runtime.updateApplicationsResources(updates)
    } catch (err) {
      this.#runtime.logger.error({ err }, 'Failed to apply worker corrections')
    }
    return correctedWorkersCountByAppId
  }

  #getScalingTargets (workersCountByAppId) {
    const now = Date.now()
    const targetByAppId = Object.create(null)
    const heapPerWorkerByAppId = Object.create(null)

    let totalWorkersCount = 0
    let heapMemory = 0

    for (const appId in workersCountByAppId) {
      const workersCount = workersCountByAppId[appId]
      totalWorkersCount += workersCount

      const appScaler = this.#appScalers.get(appId)
      if (!appScaler) continue

      targetByAppId[appId] = appScaler.process(now)

      const heapPerWorker = appScaler.getHeapPerWorker()
      heapPerWorkerByAppId[appId] = heapPerWorker
      heapMemory += (heapPerWorker ?? 0) * workersCount
    }

    // Workers share the process, so the memory outside their heaps is split equally.
    // It includes the static cost of the process, so the estimate is usually too high.
    const nonHeapMemory = Math.max(0, process.memoryUsage.rss() - heapMemory)
    const nonHeapMemoryPerWorker = nonHeapMemory / totalWorkersCount

    const apps = []
    for (const appId in workersCountByAppId) {
      const workersCount = workersCountByAppId[appId]
      const appScaler = this.#appScalers.get(appId)

      // Unmanaged workers still occupy capacity
      if (!appScaler) {
        apps.push({
          appId,
          priority: 0,
          minimum: workersCount,
          workersCount,
          target: workersCount,
          relativeIncrease: 0,
          estimatedWorkerMemory: null
        })
        continue
      }

      const { priority, minimum, maximum } = this.#appConfigs.get(appId)
      // An application above its maximum is scaled down to it, even during its cooldowns
      let target = targetByAppId[appId] ?? workersCount
      if (workersCount > maximum) {
        target = Math.min(target, maximum)
      }
      const heapPerWorker = heapPerWorkerByAppId[appId]

      // The cooldowns are ignored, so an overloaded application does not look idle during them
      const desiredTarget = appScaler.desiredTargetCount ?? target
      const relativeIncrease = (desiredTarget - workersCount) / workersCount

      let estimatedWorkerMemory = null
      if (heapPerWorker !== null) {
        estimatedWorkerMemory = heapPerWorker + nonHeapMemoryPerWorker
      }

      apps.push({
        appId,
        priority,
        minimum,
        workersCount,
        target,
        relativeIncrease,
        estimatedWorkerMemory
      })
    }

    // The most important applications scale up first and scale down last
    apps.sort((a, b) => b.priority - a.priority || b.relativeIncrease - a.relativeIncrease)
    return apps
  }

  async #applyScaleDowns (apps) {
    const updates = []
    for (const { appId, target } of apps) {
      // An application can be removed while the memory is read
      const appScaler = this.#appScalers.get(appId)
      if (!appScaler) continue

      appScaler.setTargetCount(target)
      updates.push({ application: appId, workers: target })
    }
    if (updates.length === 0) return

    try {
      await this.#runtime.updateApplicationsResources(updates)
    } catch (err) {
      this.#runtime.logger.error({ err }, 'Failed to scale down application workers')
    }
  }

  async #applyScaleUp ({ appId, workersCount }, scaleUpCount) {
    const target = workersCount + scaleUpCount
    this.#runtime.logger.info(`Scaling up the "${appId}" app to ${target} workers`)
    this.#appScalers.get(appId).setTargetCount(target)

    try {
      await this.#runtime.updateApplicationsResources([{ application: appId, workers: target }])
    } catch (err) {
      this.#runtime.logger.error({ err }, 'Failed to scale up application workers')
    }
  }

  // Returns the first application that fits in memory. Only the highest priority can scale up,
  // so if none of its applications fits, returns the first one to free the memory for it.
  #getScaleUpCandidate (sortedApps, availableMemory) {
    let firstCandidate = null
    for (const app of sortedApps) {
      if (!this.#appScalers.has(app.appId)) continue

      if (app.estimatedWorkerMemory === null) {
        this.#runtime.logger.warn(`Cannot scale up the "${app.appId}" app until heap measurements are available.`)
        continue
      }
      if (firstCandidate !== null && app.priority < firstCandidate.priority) break

      if (app.estimatedWorkerMemory <= availableMemory) return app

      this.#runtime.logger.warn(`Not enough available memory to scale up the "${app.appId}" app.`)
      firstCandidate ??= app
    }
    return firstCandidate
  }

  // Returns the applications that have to give up workers for the one with a higher priority
  #getLowerPriorityScaleDowns (sortedApps, scaleUpCandidate, scaleUpCount) {
    let scaleDownCount = scaleUpCount

    // Without enough memory only one worker is stopped, and only when
    // the memory of the last stopped worker is not shown as used anymore
    const hasEnoughMemory = scaleUpCount > 0
    if (!hasEnoughMemory) {
      const timeSinceWorkerExit = Date.now() - this.#lastWorkerExitTime
      if (timeSinceWorkerExit < MEMORY_RELEASE_TIME_MS) return []

      scaleDownCount = 1
    }

    const scaleDownApps = []
    for (let i = sortedApps.length - 1; i >= 0 && scaleDownCount > 0; i--) {
      const app = sortedApps[i]
      if (app.priority >= scaleUpCandidate.priority) break

      const stoppedWorkersCount = Math.min(app.workersCount - app.minimum, scaleDownCount)
      if (stoppedWorkersCount <= 0) continue

      const target = app.workersCount - stoppedWorkersCount
      scaleDownCount -= stoppedWorkersCount
      scaleDownApps.push({ ...app, target })

      this.#runtime.logger.info(
        `Scaling down the "${app.appId}" app to ${target} workers ` +
        `to free resources for the "${scaleUpCandidate.appId}" app with a higher priority`
      )
    }
    return scaleDownApps
  }

  async #getLiveWorkers () {
    const workers = await this.#runtime.getWorkers(true)
    // The copied status can be stale after awaiting the snapshot. Prefer the
    // live worker status, and retain starting/stopping workers for budgeting.
    return Object.entries(workers).filter(([, { raw, status }]) => {
      return (raw?.[kWorkerStatus] ?? status) !== 'exited'
    })
  }

  async #getWorkerCounts () {
    const workers = await this.#getLiveWorkers()

    const actualCountsByAppId = Object.create(null)
    for (const [, { application }] of workers) {
      actualCountsByAppId[application] ??= 0
      actualCountsByAppId[application] += 1
    }

    for (const appId of this.#appScalers.keys()) {
      actualCountsByAppId[appId] ??= 0
    }
    return actualCountsByAppId
  }

  async #getAvailableMemory () {
    const { used } = await readMemory()
    return this.#maxTotalMemory - used
  }
}
