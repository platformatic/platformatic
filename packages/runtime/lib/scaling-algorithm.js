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
    let totalAvailableMemory = options.availableMemory ?? Infinity

    const appsInfo = []

    for (const applicationId in appsWorkersInfo) {
      const workersCount = appsWorkersInfo[applicationId]
      totalWorkersCount += workersCount

      const config = this.#appsConfigs[applicationId]
      if (!config) continue

      const { heapUsed } = this.#calculateAppAvgMetrics(applicationId)

      appsInfo.push({
        applicationId,
        workersCount,
        minWorkers: config.minWorkers ?? 1,
        maxWorkers: config.maxWorkers ?? this.#maxTotalWorkers,
        priority: config.priority,
        avgHeapUsed: heapUsed || 0
      })
    }

    const recommendations = []
    const scaleUpCandidates = []

    for (const app of appsInfo) {
      const { applicationId, workersCount, minWorkers, maxWorkers, avgHeapUsed } = app
      const { recommendation, scaleUpELU } = this.#getApplicationScaleRecommendation(applicationId)

      // Without metrics the load is not known, assume that the application is busy
      app.elu = Number.isNaN(scaleUpELU) ? 1 : scaleUpELU

      if (workersCount < minWorkers) {
        recommendations.push({
          applicationId,
          workersCount: minWorkers,
          direction: 'up'
        })

        app.workersCount = minWorkers
        const newWorkersCount = minWorkers - workersCount
        totalWorkersCount += newWorkersCount
        totalAvailableMemory -= newWorkersCount * avgHeapUsed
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
        continue
      }

      if (recommendation === 'scaleDown' && workersCount > minWorkers) {
        recommendations.push({
          applicationId,
          workersCount: workersCount - 1,
          direction: 'down'
        })

        app.workersCount = workersCount - 1
        totalWorkersCount--
        totalAvailableMemory += avgHeapUsed
      } else if (recommendation === 'scaleUp' && workersCount < maxWorkers) {
        scaleUpCandidates.push(app)
      }
    }

    const scaleUpCandidate = this.#getScaleUpCandidate(scaleUpCandidates, totalAvailableMemory)
    if (scaleUpCandidate === null) return recommendations

    let hasEnoughMemory = scaleUpCandidate.avgHeapUsed < totalAvailableMemory
    if (totalWorkersCount >= this.#maxTotalWorkers || !hasEnoughMemory) {
      // There is no room for a new worker, take one from an application with a lower priority
      const scaleDownCandidate = this.#getScaleDownCandidate(appsInfo, scaleUpCandidate.priority)
      if (scaleDownCandidate === null) return recommendations

      scaleDownCandidate.workersCount--
      totalWorkersCount--
      totalAvailableMemory += scaleDownCandidate.avgHeapUsed
      hasEnoughMemory = scaleUpCandidate.avgHeapUsed < totalAvailableMemory

      // The application might be already scaling down
      const recommendation = recommendations.find(
        r => r.applicationId === scaleDownCandidate.applicationId
      )
      if (recommendation) {
        recommendation.workersCount = scaleDownCandidate.workersCount
        recommendation.prioritizedApp = scaleUpCandidate.applicationId
      } else {
        recommendations.push({
          applicationId: scaleDownCandidate.applicationId,
          workersCount: scaleDownCandidate.workersCount,
          direction: 'down',
          prioritizedApp: scaleUpCandidate.applicationId
        })
      }
    }

    // One worker might be not enough to free the memory, the next one is taken in the next cycle
    if (totalWorkersCount < this.#maxTotalWorkers && hasEnoughMemory) {
      recommendations.push({
        applicationId: scaleUpCandidate.applicationId,
        workersCount: scaleUpCandidate.workersCount + 1,
        direction: 'up'
      })
    }

    return recommendations
  }

  // Only the highest priority can scale up, the lower ones wait until it gets its workers.
  // Among the equal ones prefer the application whose new worker fits in the memory.
  #getScaleUpCandidate (apps, availableMemory) {
    let scaleUpCandidate = null

    for (const app of apps) {
      if (scaleUpCandidate === null) {
        scaleUpCandidate = app
        continue
      }

      if (app.priority !== scaleUpCandidate.priority) {
        if (app.priority > scaleUpCandidate.priority) {
          scaleUpCandidate = app
        }
        continue
      }

      const hasMemoryForApp = app.avgHeapUsed < availableMemory
      const hasMemoryForCandidate = scaleUpCandidate.avgHeapUsed < availableMemory

      if (hasMemoryForApp !== hasMemoryForCandidate) {
        if (hasMemoryForApp) {
          scaleUpCandidate = app
        }
        continue
      }

      if (app.elu !== scaleUpCandidate.elu) {
        if (app.elu > scaleUpCandidate.elu) {
          scaleUpCandidate = app
        }
        continue
      }

      if (app.workersCount < scaleUpCandidate.workersCount) {
        scaleUpCandidate = app
      }
    }

    return scaleUpCandidate
  }

  // An application can give up a worker only to the one with a higher priority
  #getScaleDownCandidate (apps, scaleUpPriority) {
    let scaleDownCandidate = null

    for (const app of apps) {
      if (app.priority >= scaleUpPriority || app.workersCount <= app.minWorkers) continue

      if (scaleDownCandidate === null) {
        scaleDownCandidate = app
        continue
      }

      if (app.priority !== scaleDownCandidate.priority) {
        if (app.priority < scaleDownCandidate.priority) {
          scaleDownCandidate = app
        }
        continue
      }

      if (app.elu !== scaleDownCandidate.elu) {
        if (app.elu < scaleDownCandidate.elu) {
          scaleDownCandidate = app
        }
        continue
      }

      if (app.workersCount > scaleDownCandidate.workersCount) {
        scaleDownCandidate = app
      }
    }

    return scaleDownCandidate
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
