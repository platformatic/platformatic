export const scaleUpTimeWindow = 10_000
export const scaleDownTimeWindow = 60_000

export class ScalingAlgorithm {
  #maxTotalWorkers
  #appsMetrics
  #appsConfigs
  #scaleUpELU
  #scaleDownELU

  constructor (options = {}) {
    this.#maxTotalWorkers = options.maxTotalWorkers ?? Infinity
    this.#appsConfigs = options.applications ?? {}
    this.#appsMetrics = {}
    this.#scaleUpELU = options.scaleUpELU ?? 0.8
    this.#scaleDownELU = options.scaleDownELU ?? 0.2
  }

  addApplication (id, config = {}) {
    config.scaleUpELU ??= this.#scaleUpELU
    config.scaleDownELU ??= this.#scaleDownELU
    config.priority ??= 0

    this.#appsConfigs[id] = config
    this.#appsMetrics[id] ??= {}
  }

  removeApplication (id) {
    delete this.#appsConfigs[id]
    delete this.#appsMetrics[id]
  }

  addWorkerHealthInfo (healthInfo) {
    const { workerId, applicationId, elu, heapUsed } = healthInfo
    const timestamp = Date.now()

    if (!this.#appsMetrics[applicationId]) {
      throw new Error(`Missing application "${applicationId}" in the scaling algorithm.`)
    }

    if (!this.#appsMetrics[applicationId][workerId]) {
      this.#appsMetrics[applicationId][workerId] = []
    }
    this.#appsMetrics[applicationId][workerId].push({
      elu,
      timestamp,
      heapUsed
    })
    this.#removeOutdatedAppELUs(applicationId)
  }

  getRecommendations (appsWorkersInfo, options = {}) {
    let totalWorkersCount = 0
    let totalHeapUsed = 0
    let totalAvailableMemory = options.availableMemory ?? Infinity

    const apps = []

    for (const applicationId in appsWorkersInfo) {
      const workersCount = appsWorkersInfo[applicationId]
      totalWorkersCount += workersCount

      // An application can have running workers before it is added to the scaler, or while it is
      // being removed from it: its workers count towards the total, but it gets no recommendation.
      const config = this.#appsConfigs[applicationId]
      if (!config) continue

      const { recommendation, scaleUpELU } = this.#getApplicationScaleRecommendation(applicationId)
      const { heapUsed } = this.#calculateAppAvgMetrics(applicationId)
      const avgHeapUsed = heapUsed || 0
      totalHeapUsed += avgHeapUsed * workersCount

      apps.push({
        applicationId,
        workersCount,
        minWorkers: config.minWorkers ?? 1,
        maxWorkers: config.maxWorkers ?? this.#maxTotalWorkers,
        priority: config.priority,
        // Without metrics the load is not known, assume that the application is busy
        elu: Number.isNaN(scaleUpELU) ? 1 : scaleUpELU,
        avgHeapUsed,
        recommendation
      })
    }

    // The most important applications scale up first and scale down last
    apps.sort((a, b) => b.priority - a.priority || b.elu - a.elu || a.workersCount - b.workersCount)

    // Workers share the process, so the memory outside their heaps is split equally.
    // It includes the static cost of the process, so the estimate is usually too high.
    const processMemory = options.processMemory ?? 0
    const nonHeapMemory = Math.max(0, processMemory - totalHeapUsed)
    const nonHeapMemoryPerWorker = nonHeapMemory / totalWorkersCount

    const recommendations = []
    const scaleUpApps = []
    let hasScaleDowns = false

    for (const app of apps) {
      const { applicationId, workersCount, minWorkers, maxWorkers, avgHeapUsed } = app
      app.estimatedWorkerMemory = avgHeapUsed + nonHeapMemoryPerWorker

      if (workersCount < minWorkers) {
        recommendations.push({
          applicationId,
          workersCount: minWorkers,
          direction: 'up'
        })

        app.workersCount = minWorkers
        const newWorkersCount = minWorkers - workersCount
        totalWorkersCount += newWorkersCount
        totalAvailableMemory -= newWorkersCount * app.estimatedWorkerMemory
        continue
      }

      if (workersCount > maxWorkers) {
        recommendations.push({
          applicationId,
          workersCount: maxWorkers,
          direction: 'down'
        })

        app.workersCount = maxWorkers
        const removedWorkersCount = workersCount - maxWorkers
        totalWorkersCount -= removedWorkersCount
        totalAvailableMemory += removedWorkersCount * avgHeapUsed
        hasScaleDowns = true
        continue
      }

      if (app.recommendation === 'scaleDown' && workersCount > minWorkers) {
        recommendations.push({
          applicationId,
          workersCount: workersCount - 1,
          direction: 'down'
        })

        app.workersCount = workersCount - 1
        totalWorkersCount--
        totalAvailableMemory += avgHeapUsed
        hasScaleDowns = true
      } else if (app.recommendation === 'scaleUp' && workersCount < maxWorkers) {
        scaleUpApps.push(app)
      }
    }

    const scaleUpCandidate = this.#getScaleUpCandidate(scaleUpApps, totalAvailableMemory)
    if (scaleUpCandidate === null) return recommendations

    const hasEnoughMemory = scaleUpCandidate.estimatedWorkerMemory < totalAvailableMemory
    if (totalWorkersCount < this.#maxTotalWorkers && hasEnoughMemory) {
      recommendations.push({
        applicationId: scaleUpCandidate.applicationId,
        workersCount: scaleUpCandidate.workersCount + 1,
        direction: 'up'
      })
      return recommendations
    }

    // If some workers were just stopped, the next cycle checks if that was enough
    if (hasScaleDowns) return recommendations

    // There is no room for a new worker, take one from an application with a lower priority.
    // The new worker starts in one of the next cycles, when the room is really free.
    const scaleDownCandidate = this.#getScaleDownCandidate(apps, scaleUpCandidate.priority)
    if (scaleDownCandidate !== null) {
      recommendations.push({
        applicationId: scaleDownCandidate.applicationId,
        workersCount: scaleDownCandidate.workersCount - 1,
        direction: 'down',
        prioritizedApp: scaleUpCandidate.applicationId
      })
    }

    return recommendations
  }

  // Returns the first application that fits in memory. Only the highest priority can scale up,
  // so if none of its applications fits, returns the first one to free the memory for it.
  #getScaleUpCandidate (sortedApps, availableMemory) {
    const firstCandidate = sortedApps[0] ?? null

    for (const app of sortedApps) {
      if (app.priority < firstCandidate.priority) break
      if (app.estimatedWorkerMemory < availableMemory) return app
    }

    return firstCandidate
  }

  // Returns the least important application that can give up a worker
  #getScaleDownCandidate (sortedApps, scaleUpPriority) {
    for (let i = sortedApps.length - 1; i >= 0; i--) {
      const app = sortedApps[i]
      if (app.priority >= scaleUpPriority) break
      if (app.workersCount > app.minWorkers) return app
    }

    return null
  }

  #calculateAppAvgMetrics (applicationId, options = {}) {
    this.#removeOutdatedAppELUs(applicationId)

    const appMetrics = this.#appsMetrics[applicationId]
    if (!appMetrics) return { elu: 0, heapUsed: 0 }

    const defaultTimeWindow = this.#getMetricsTimeWindow()
    const timeWindow = options.timeWindow ?? defaultTimeWindow

    let eluSum = 0
    let heapUsedSum = 0
    let count = 0

    const now = Date.now()

    for (const workerId in appMetrics) {
      const workerMetrics = appMetrics[workerId]

      let workerELUSum = 0
      let workerHeapUsedSum = 0
      let metricCount = 0

      for (const metric of workerMetrics) {
        if (metric.timestamp < now - timeWindow) continue
        workerELUSum += metric.elu
        workerHeapUsedSum += metric.heapUsed
        metricCount++
      }

      if (metricCount === 0) continue

      eluSum += workerELUSum / metricCount
      heapUsedSum += workerHeapUsedSum / metricCount
      count++
    }

    const elu = Math.round((eluSum / count) * 100) / 100
    const heapUsed = Math.round((heapUsedSum / count) * 100) / 100
    return { elu, heapUsed }
  }

  #removeOutdatedAppELUs (applicationId) {
    const appELUs = this.#appsMetrics[applicationId]
    if (!appELUs) return

    const now = Date.now()
    const timeWindow = this.#getMetricsTimeWindow()

    for (const workerId in appELUs) {
      const workerELUs = appELUs[workerId]

      let firstValidIndex = -1
      for (let i = 0; i < workerELUs.length; i++) {
        const timestamp = workerELUs[i].timestamp
        if (timestamp >= now - timeWindow) {
          firstValidIndex = i
          break
        }
      }

      if (firstValidIndex > 0) {
        // Remove all outdated entries before the first valid one
        workerELUs.splice(0, firstValidIndex)
      } else if (firstValidIndex === -1) {
        // All entries are outdated, clear the array
        workerELUs.length = 0
      }

      // If there are no more workerELUs, remove the workerId
      if (workerELUs.length === 0) {
        delete appELUs[workerId]
      }
    }
  }

  #getMetricsTimeWindow () {
    return Math.max(scaleUpTimeWindow, scaleDownTimeWindow)
  }

  #getApplicationScaleRecommendation (applicationId) {
    const { elu: scaleUpELU } = this.#calculateAppAvgMetrics(applicationId, { timeWindow: scaleUpTimeWindow })
    const { elu: scaleDownELU } = this.#calculateAppAvgMetrics(applicationId, { timeWindow: scaleDownTimeWindow })
    const { heapUsed: avgHeapUsage } = this.#calculateAppAvgMetrics(applicationId)
    const config = this.#appsConfigs[applicationId]

    let recommendation = null
    if (scaleUpELU > config.scaleUpELU) {
      recommendation = 'scaleUp'
    }
    if (scaleDownELU < config.scaleDownELU) {
      recommendation = 'scaleDown'
    }

    return { recommendation, scaleUpELU, scaleDownELU, avgHeapUsage }
  }
}
