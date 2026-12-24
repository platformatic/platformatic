import assert from 'node:assert'
import { test } from 'node:test'
import { scaleDownTimeWindow, ScalingAlgorithm } from '../lib/scaling-algorithm.js'

test('ScalingAlgorithm - should scale down if app ELUs are lower the treshold', async () => {
  const scaleDownELU = 0.2
  const scalingAlgorithm = new ScalingAlgorithm()
  scalingAlgorithm.addApplication('app-1', { scaleDownELU })

  const applicationId = 'app-1'
  const workersCount = 2

  const { appsWorkersInfo, healthInfo } = generateMetadata([{ applicationId, maxELU: scaleDownELU, workersCount }])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 1)

  const recommendation = recommendations[0]
  assert.strictEqual(recommendation.applicationId, applicationId)
  assert.strictEqual(recommendation.workersCount, 1)
  assert.strictEqual(recommendation.direction, 'down')
})

test('ScalingAlgorithm - should not scale down if there is 1 worker', async () => {
  const scaleDownELU = 0.2
  const scalingAlgorithm = new ScalingAlgorithm({ scaleDownELU })
  scalingAlgorithm.addApplication('app-1', { scaleDownELU })

  const applicationId = 'app-1'

  const { appsWorkersInfo, healthInfo } = generateMetadata([{ applicationId, maxELU: scaleDownELU, workersCount: 1 }])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 0)
})

test('ScalingAlgorithm - should scale up if the max workers is reached', async () => {
  const maxTotalWorkers = 2
  const scalingAlgorithm = new ScalingAlgorithm({ maxTotalWorkers })
  scalingAlgorithm.addApplication('app-1')

  const applicationId = 'app-1'
  const workersCount = maxTotalWorkers

  const { appsWorkersInfo, healthInfo } = generateMetadata([{ applicationId, maxELU: 1, workersCount }])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 0)
})

test('ScalingAlgorithm - should scale up if elu is higher than treshold', async () => {
  const scaleUpELU = 0.8
  const scalingAlgorithm = new ScalingAlgorithm()
  scalingAlgorithm.addApplication('app-1', { scaleUpELU })

  const applicationId = 'app-1'

  const { appsWorkersInfo, healthInfo } = generateMetadata([{ applicationId, minELU: scaleUpELU, workersCount: 1 }])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 1)

  const recommendation = recommendations[0]
  assert.strictEqual(recommendation.applicationId, applicationId)
  assert.strictEqual(recommendation.workersCount, 2)
  assert.strictEqual(recommendation.direction, 'up')
})

test('ScalingAlgorithm - should not scale if elu is between tresholds', async () => {
  const scaleDownELU = 0.2
  const scaleUpELU = 0.8
  const scalingAlgorithm = new ScalingAlgorithm()
  scalingAlgorithm.addApplication('app-1', { scaleDownELU, scaleUpELU })

  const applicationId = 'app-1'

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    {
      applicationId,
      minELU: scaleDownELU,
      maxELU: scaleUpELU,
      workersCount: 1
    }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 0)
})

test('ScalingAlgorithm - should scale up only one app per recommendation', async () => {
  const scaleUpELU = 0.8
  const scalingAlgorithm = new ScalingAlgorithm({ scaleUpELU })
  scalingAlgorithm.addApplication('app-1')
  scalingAlgorithm.addApplication('app-2')
  scalingAlgorithm.addApplication('app-3')

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', minELU: scaleUpELU, workersCount: 1 },
    { applicationId: 'app-2', minELU: scaleUpELU, workersCount: 1 },
    { applicationId: 'app-3', minELU: scaleUpELU, workersCount: 1 }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 1)

  const recommendation = recommendations[0]
  assert.strictEqual(recommendation.workersCount, 2)
  assert.strictEqual(recommendation.direction, 'up')
})

test('ScalingAlgorithm - should not scale up there is not enough workers', async () => {
  const scaleUpELU = 0.8
  const scaleDownELU = 0.2
  const maxTotalWorkers = 8

  const scalingAlgorithm = new ScalingAlgorithm({
    maxTotalWorkers,
    scaleUpELU,
    scaleDownELU
  })
  scalingAlgorithm.addApplication('app-1')
  scalingAlgorithm.addApplication('app-2')
  scalingAlgorithm.addApplication('app-3')
  scalingAlgorithm.addApplication('app-4')

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', elu: 0.99, workersCount: 2 },
    { applicationId: 'app-2', elu: 0.95, workersCount: 2 },
    { applicationId: 'app-3', elu: 0.6, workersCount: 2 },
    { applicationId: 'app-4', elu: 0.4, workersCount: 2 }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 0)
})

test('ScalingAlgorithm - should scale down many apps per recommendation', async () => {
  const scaleDownELU = 0.2
  const scalingAlgorithm = new ScalingAlgorithm()
  scalingAlgorithm.addApplication('app-1', { scaleDownELU })
  scalingAlgorithm.addApplication('app-2', { scaleDownELU })
  scalingAlgorithm.addApplication('app-3', { scaleDownELU })

  const appsCount = 3
  const workersCount = 4

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', maxELU: scaleDownELU, workersCount },
    { applicationId: 'app-2', maxELU: scaleDownELU, workersCount },
    { applicationId: 'app-3', maxELU: scaleDownELU, workersCount }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, appsCount)

  for (let i = 1; i <= appsCount; i++) {
    const recommendation = recommendations.find(r => r.applicationId === `app-${i}`)
    assert.strictEqual(recommendation.workersCount, workersCount - 1)
    assert.strictEqual(recommendation.direction, 'down')
  }
})

test('ScalingAlgorithm - should not scale if the application max workers is reached', async () => {
  const scalingAlgorithm = new ScalingAlgorithm({ maxTotalWorkers: 10 })
  scalingAlgorithm.addApplication('app-1', { maxWorkers: 5 })
  scalingAlgorithm.addApplication('app-2')

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', elu: 1, workersCount: 5 },
    { applicationId: 'app-2', elu: 0.95, workersCount: 3 }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 1)

  const recommendation = recommendations[0]

  // The app-1 is not scaled because it has max workers
  // even if the elu is higher than the app-2
  // The app-2 is scaled instead
  assert.strictEqual(recommendation.applicationId, 'app-2')
  assert.strictEqual(recommendation.workersCount, 4)
  assert.strictEqual(recommendation.direction, 'up')
})

test('ScalingAlgorithm - should scale up apps to their min workers if the actual workers count is lower', async () => {
  const scalingAlgorithm = new ScalingAlgorithm({ minWorkers: 2, scaleUpELU: 0.8 })
  scalingAlgorithm.addApplication('app-1', { minWorkers: 2 })
  scalingAlgorithm.addApplication('app-2', { minWorkers: 3 })
  scalingAlgorithm.addApplication('app-3', { minWorkers: 4 })

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', elu: 1, workersCount: 1 },
    { applicationId: 'app-2', elu: 1, workersCount: 1 },
    { applicationId: 'app-3', elu: 1, workersCount: 1 }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.strictEqual(recommendations.length, 3)

  const scaleUpRecommendation = recommendations[0]
  assert.strictEqual(scaleUpRecommendation.applicationId, 'app-1')
  assert.strictEqual(scaleUpRecommendation.workersCount, 2)
  assert.strictEqual(scaleUpRecommendation.direction, 'up')

  const scaleUpRecommendation2 = recommendations[1]
  assert.strictEqual(scaleUpRecommendation2.applicationId, 'app-2')
  assert.strictEqual(scaleUpRecommendation2.workersCount, 3)
  assert.strictEqual(scaleUpRecommendation2.direction, 'up')

  const scaleUpRecommendation3 = recommendations[2]
  assert.strictEqual(scaleUpRecommendation3.applicationId, 'app-3')
  assert.strictEqual(scaleUpRecommendation3.workersCount, 4)
  assert.strictEqual(scaleUpRecommendation3.direction, 'up')
})

test('ScalingAlgorithm - should not scale if there is not enough memory', async () => {
  const scalingAlgorithm = new ScalingAlgorithm({ scaleUpELU: 0.8 })
  scalingAlgorithm.addApplication('app-1')
  scalingAlgorithm.addApplication('app-2')
  scalingAlgorithm.addApplication('app-3')

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', elu: 1, heapUsed: 1000, workersCount: 1 },
    { applicationId: 'app-2', elu: 1, heapUsed: 1000, workersCount: 1 },
    { applicationId: 'app-3', elu: 1, heapUsed: 1000, workersCount: 1 }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo, {
    availableMemory: 500
  })
  assert.strictEqual(recommendations.length, 0)
})

test('ScalingAlgorithm - should scale an application that has enough memory', async () => {
  const scalingAlgorithm = new ScalingAlgorithm()
  scalingAlgorithm.addApplication('app-1')
  scalingAlgorithm.addApplication('app-2')
  scalingAlgorithm.addApplication('app-3')

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', elu: 1, heapUsed: 2000, workersCount: 1 },
    { applicationId: 'app-2', elu: 1, heapUsed: 1000, workersCount: 1 },
    { applicationId: 'app-3', elu: 1, heapUsed: 3000, workersCount: 1 }
  ])

  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo, {
    availableMemory: 1200
  })
  assert.strictEqual(recommendations.length, 1)

  const recommendation = recommendations[0]
  assert.strictEqual(recommendation.applicationId, 'app-2')
  assert.strictEqual(recommendation.workersCount, 2)
  assert.strictEqual(recommendation.direction, 'up')
})

test('ScalingAlgorithm - should reserve memory when scaling an app to its minimum workers', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'app-1', elu: 0.5, heapUsed: 100, workersCount: 1 },
      { applicationId: 'app-2', elu: 1, heapUsed: 150, workersCount: 1 }
    ],
    appsConfigs: {
      'app-1': { minWorkers: 3 }
    },
    availableMemory: 200
  })

  assert.deepStrictEqual(recommendations, [
    {
      applicationId: 'app-1',
      workersCount: 3,
      direction: 'up'
    }
  ])
})

test('ScalingAlgorithm - should reclaim memory when scaling an app down to its maximum workers', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'app-1', elu: 0.5, heapUsed: 100, workersCount: 2 },
      { applicationId: 'app-2', elu: 1, heapUsed: 80, workersCount: 1 }
    ],
    appsConfigs: {
      'app-1': { maxWorkers: 1 }
    },
    availableMemory: 50
  })

  assert.deepStrictEqual(recommendations, [
    {
      applicationId: 'app-1',
      workersCount: 1,
      direction: 'down'
    },
    {
      applicationId: 'app-2',
      workersCount: 2,
      direction: 'up'
    }
  ])
})

test('ScalingAlgorithm - should reclaim memory when scaling an app down based on ELU', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'app-1', elu: 0.1, heapUsed: 100, workersCount: 2 },
      { applicationId: 'app-2', elu: 1, heapUsed: 80, workersCount: 1 }
    ],
    availableMemory: 50
  })

  assert.deepStrictEqual(recommendations, [
    {
      applicationId: 'app-1',
      workersCount: 1,
      direction: 'down'
    },
    {
      applicationId: 'app-2',
      workersCount: 2,
      direction: 'up'
    }
  ])
})

test('ScalingAlgorithm - should skip an application that is not added yet, counting its workers', () => {
  const scaleUpELU = 0.8
  const scalingAlgorithm = new ScalingAlgorithm({ maxTotalWorkers: 4 })
  scalingAlgorithm.addApplication('app-1', { scaleUpELU })

  // app-2 has running workers, but is not added to the scaling algorithm yet.
  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', minELU: scaleUpELU, workersCount: 1 },
    { applicationId: 'app-2', minELU: scaleUpELU, workersCount: 2 }
  ])

  for (const health of healthInfo) {
    if (health.applicationId === 'app-1') scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.deepStrictEqual(recommendations, [{ applicationId: 'app-1', workersCount: 2, direction: 'up' }])

  // Its workers count towards the total: with app-1 scaled, there is no worker left to add.
  const full = scalingAlgorithm.getRecommendations({ ...appsWorkersInfo, 'app-1': 2 })
  assert.deepStrictEqual(full, [])
})

test('ScalingAlgorithm - should scale up the app with the highest ELU', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'app-1', elu: 0.85, workersCount: 1 },
      { applicationId: 'app-2', elu: 0.99, workersCount: 1 },
      { applicationId: 'app-3', elu: 0.9, workersCount: 1 }
    ]
  })

  assert.deepStrictEqual(recommendations, [
    {
      applicationId: 'app-2',
      workersCount: 2,
      direction: 'up'
    }
  ])
})

test('ScalingAlgorithm - should scale up the app with fewer workers if ELUs are equal', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'app-1', elu: 0.9, workersCount: 2 },
      { applicationId: 'app-2', elu: 0.9, workersCount: 1 }
    ]
  })

  assert.deepStrictEqual(recommendations, [
    {
      applicationId: 'app-2',
      workersCount: 2,
      direction: 'up'
    }
  ])
})

test('ScalingAlgorithm - should ignore metrics older than the scale down time window', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

  const scalingAlgorithm = new ScalingAlgorithm()
  scalingAlgorithm.addApplication('app-1')

  const oldMetrics = generateMetadata([{ applicationId: 'app-1', elu: 1, heapUsed: 1000 }])
  for (const health of oldMetrics.healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  t.mock.timers.tick(scaleDownTimeWindow + 1000)

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'app-1', elu: 1, heapUsed: 100 }
  ])
  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  // The outdated 1000 heap samples must not count: 100 fits in 500, their average does not
  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo, {
    availableMemory: 500
  })

  assert.deepStrictEqual(recommendations, [
    {
      applicationId: 'app-1',
      workersCount: 2,
      direction: 'up'
    }
  ])
})

test('ScalingAlgorithm - should skip the app with the highest ELU if it does not fit in memory', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'big', elu: 0.95, heapUsed: 1000, workersCount: 1 },
      { applicationId: 'small', elu: 0.9, heapUsed: 100, workersCount: 1 }
    ],
    availableMemory: 500
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'small', workersCount: 2, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should scale up the app with the highest priority first', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'low', elu: 0.99, workersCount: 1 },
      { applicationId: 'high', elu: 0.85, workersCount: 3 }
    ],
    appsConfigs: { high: { priority: 10 } }
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'high', workersCount: 4, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should use the ELU to choose between apps with the same priority', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'low', elu: 1, workersCount: 1 },
      { applicationId: 'high-1', elu: 0.85, workersCount: 1 },
      { applicationId: 'high-2', elu: 0.95, workersCount: 1 }
    ],
    appsConfigs: { 'high-1': { priority: 10 }, 'high-2': { priority: 10 } }
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'high-2', workersCount: 2, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should treat a negative priority as lower than the default', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'negative', elu: 0.99, workersCount: 1 },
      { applicationId: 'default', elu: 0.85, workersCount: 1 }
    ],
    appsConfigs: { negative: { priority: -1 } }
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'default', workersCount: 2, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should scale up a low priority app if the high one reached its max', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, workersCount: 4 },
      { applicationId: 'low', elu: 0.9, workersCount: 2 }
    ],
    appsConfigs: { high: { priority: 10, maxWorkers: 4 } },
    maxTotalWorkers: 8
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'low', workersCount: 3, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should not take workers for an app that reached its max', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, workersCount: 4 },
      { applicationId: 'low', elu: 0.5, workersCount: 4 }
    ],
    appsConfigs: { high: { priority: 10, maxWorkers: 4 } },
    maxTotalWorkers: 8
  })

  assert.deepStrictEqual(recommendations, [])
})

test('ScalingAlgorithm - should take a worker from a busy low priority app at the total limit', () => {
  const applications = [
    { applicationId: 'high', elu: 0.85, workersCount: 2 },
    { applicationId: 'low', elu: 1, workersCount: 6 }
  ]
  const appsConfigs = { high: { priority: 10 } }

  const first = getRecommendations({ applications, appsConfigs, maxTotalWorkers: 8 })
  assert.deepStrictEqual(first, [
    { applicationId: 'low', workersCount: 5, direction: 'down', prioritizedApp: 'high' }
  ])

  // The new worker starts in the next cycle
  applications[1].workersCount = 5
  const second = getRecommendations({ applications, appsConfigs, maxTotalWorkers: 8 })
  assert.deepStrictEqual(second, [
    { applicationId: 'high', workersCount: 3, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should not take a worker if there is enough room', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, workersCount: 2 },
      { applicationId: 'low', elu: 0.5, workersCount: 5 }
    ],
    appsConfigs: { high: { priority: 10 } },
    maxTotalWorkers: 8
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'high', workersCount: 3, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should not take a worker if a scale down frees enough room', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, workersCount: 2 },
      { applicationId: 'idle', elu: 0.1, workersCount: 3 },
      { applicationId: 'low', elu: 0.5, workersCount: 3 }
    ],
    appsConfigs: { high: { priority: 10 }, low: { priority: -1 } },
    maxTotalWorkers: 8
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'idle', workersCount: 2, direction: 'down' },
    { applicationId: 'high', workersCount: 3, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should take a worker from the lowest priority first', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'middle', elu: 0.3, workersCount: 3 },
      { applicationId: 'low', elu: 0.99, workersCount: 3 },
      { applicationId: 'high', elu: 1, workersCount: 2 }
    ],
    appsConfigs: { high: { priority: 10 }, middle: { priority: 5 } },
    maxTotalWorkers: 8
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'low', workersCount: 2, direction: 'down', prioritizedApp: 'high' }
  ])
})

test('ScalingAlgorithm - should take from the next priority if the lowest one is at its min', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, workersCount: 2 },
      { applicationId: 'middle', elu: 0.9, workersCount: 3 },
      { applicationId: 'low', elu: 0.3, workersCount: 3 }
    ],
    appsConfigs: { high: { priority: 10 }, middle: { priority: 5 }, low: { minWorkers: 3 } },
    maxTotalWorkers: 8
  })

  assert.deepStrictEqual(recommendations, [
    { applicationId: 'middle', workersCount: 2, direction: 'down', prioritizedApp: 'high' }
  ])
})

test('ScalingAlgorithm - should take from the app with the lowest ELU if priorities are equal', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, workersCount: 2 },
      { applicationId: 'low-1', elu: 0.7, workersCount: 4 },
      { applicationId: 'low-2', elu: 0.4, workersCount: 2 }
    ],
    appsConfigs: { high: { priority: 10 } },
    maxTotalWorkers: 8
  })

  assert.strictEqual(recommendations[0].applicationId, 'low-2')
  assert.strictEqual(recommendations[0].workersCount, 1)
})

test('ScalingAlgorithm - should take from the app with more workers if ELUs are equal', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, workersCount: 2 },
      { applicationId: 'low-1', elu: 0.5, workersCount: 2 },
      { applicationId: 'low-2', elu: 0.5, workersCount: 4 }
    ],
    appsConfigs: { high: { priority: 10 } },
    maxTotalWorkers: 8
  })

  assert.strictEqual(recommendations[0].applicationId, 'low-2')
  assert.strictEqual(recommendations[0].workersCount, 3)
})

test('ScalingAlgorithm - should never take from an app with an equal or higher priority', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'highest', elu: 0.5, workersCount: 4 },
      { applicationId: 'high-1', elu: 1, workersCount: 2 },
      { applicationId: 'high-2', elu: 0.5, workersCount: 2 }
    ],
    appsConfigs: {
      highest: { priority: 20 },
      'high-1': { priority: 10 },
      'high-2': { priority: 10 }
    },
    maxTotalWorkers: 8
  })

  assert.deepStrictEqual(recommendations, [])
})

test('ScalingAlgorithm - should not scale up low priority apps while a high one waits', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, heapUsed: 1000, workersCount: 1 },
      { applicationId: 'low', elu: 1, heapUsed: 100, workersCount: 1 }
    ],
    appsConfigs: { high: { priority: 10 } },
    availableMemory: 500
  })

  assert.deepStrictEqual(recommendations, [])
})

test('ScalingAlgorithm - should take workers one by one until there is enough memory', () => {
  const applications = [
    { applicationId: 'high', elu: 1, heapUsed: 400, workersCount: 1 },
    { applicationId: 'low', elu: 1, heapUsed: 160, workersCount: 4 }
  ]
  const appsConfigs = { high: { priority: 10 } }

  const first = getRecommendations({ applications, appsConfigs, availableMemory: 100 })
  assert.deepStrictEqual(first, [
    { applicationId: 'low', workersCount: 3, direction: 'down', prioritizedApp: 'high' }
  ])

  applications[1].workersCount = 3
  const second = getRecommendations({ applications, appsConfigs, availableMemory: 260 })
  assert.deepStrictEqual(second, [
    { applicationId: 'low', workersCount: 2, direction: 'down', prioritizedApp: 'high' }
  ])

  applications[1].workersCount = 2
  const third = getRecommendations({ applications, appsConfigs, availableMemory: 420 })
  assert.deepStrictEqual(third, [
    { applicationId: 'high', workersCount: 2, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should not take a worker in a cycle with another scale down', () => {
  const recommendations = getRecommendations({
    applications: [
      { applicationId: 'high', elu: 1, heapUsed: 400, workersCount: 1 },
      { applicationId: 'idle', elu: 0.1, heapUsed: 160, workersCount: 2 },
      { applicationId: 'low', elu: 0.5, heapUsed: 160, workersCount: 4 }
    ],
    appsConfigs: { high: { priority: 10 }, low: { priority: -1 } },
    availableMemory: 100
  })

  // One more worker is still missing, the next cycle checks it again
  assert.deepStrictEqual(recommendations, [
    { applicationId: 'idle', workersCount: 1, direction: 'down' }
  ])
})

test('ScalingAlgorithm - should count the memory outside of the heaps for a new worker', () => {
  const applications = [
    { applicationId: 'app-1', elu: 1, heapUsed: 100, workersCount: 2 },
    { applicationId: 'app-2', elu: 0.5, heapUsed: 50, workersCount: 2 }
  ]

  // 300 is used by the heaps and 200 outside of them, 50 per worker
  const first = getRecommendations({ applications, processMemory: 500, availableMemory: 140 })
  assert.deepStrictEqual(first, [])

  const second = getRecommendations({ applications, processMemory: 500, availableMemory: 160 })
  assert.deepStrictEqual(second, [
    { applicationId: 'app-1', workersCount: 3, direction: 'up' }
  ])
})

test('ScalingAlgorithm - should not change a removed app but should count its workers', () => {
  const scalingAlgorithm = new ScalingAlgorithm({ maxTotalWorkers: 6 })
  scalingAlgorithm.addApplication('high', { priority: 10 })
  scalingAlgorithm.addApplication('removed')

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'high', elu: 1, workersCount: 2 },
    { applicationId: 'removed', elu: 0.5, workersCount: 4 }
  ])
  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }
  scalingAlgorithm.removeApplication('removed')

  assert.deepStrictEqual(scalingAlgorithm.getRecommendations(appsWorkersInfo), [])
})

test('ScalingAlgorithm - should take from an app without metrics after the ones with metrics', () => {
  const scalingAlgorithm = new ScalingAlgorithm({ maxTotalWorkers: 6 })
  scalingAlgorithm.addApplication('high', { priority: 10 })
  scalingAlgorithm.addApplication('starting')
  scalingAlgorithm.addApplication('low')

  const { appsWorkersInfo, healthInfo } = generateMetadata([
    { applicationId: 'high', elu: 1, workersCount: 2 },
    { applicationId: 'starting', elu: 0, workersCount: 2 },
    { applicationId: 'low', elu: 0.9, workersCount: 2 }
  ])
  for (const health of healthInfo) {
    if (health.applicationId === 'starting') continue
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  const recommendations = scalingAlgorithm.getRecommendations(appsWorkersInfo)
  assert.deepStrictEqual(recommendations, [
    { applicationId: 'low', workersCount: 1, direction: 'down', prioritizedApp: 'high' }
  ])

  // It is the only one left, and the memory it frees is not known
  appsWorkersInfo.low = 1
  appsWorkersInfo.starting = 3
  const next = scalingAlgorithm.getRecommendations(appsWorkersInfo, { availableMemory: 10 })
  assert.deepStrictEqual(next, [
    {
      applicationId: 'starting',
      workersCount: 2,
      direction: 'down',
      prioritizedApp: 'high'
    }
  ])
})

function getRecommendations ({
  applications,
  appsConfigs = {},
  availableMemory,
  processMemory,
  maxTotalWorkers
}) {
  const scalingAlgorithm = new ScalingAlgorithm({ maxTotalWorkers })

  for (const application of applications) {
    scalingAlgorithm.addApplication(application.applicationId, appsConfigs[application.applicationId])
  }

  const { appsWorkersInfo, healthInfo } = generateMetadata(applications)
  for (const health of healthInfo) {
    scalingAlgorithm.addWorkerHealthInfo(health)
  }

  return scalingAlgorithm.getRecommendations(appsWorkersInfo, { availableMemory, processMemory })
}

function randomFloat (min, max) {
  return Math.random() * (max - min) + min
}

function generateMetadata (apps = []) {
  const healthInfo = []
  const appsWorkersInfo = {}

  for (const app of apps) {
    const elu = app.elu
    const minELU = app.minELU ?? 0
    const maxELU = app.maxELU ?? 1
    const heapUsed = app.heapUsed ?? 1000
    const applicationId = app.applicationId

    const workersCount = app.workersCount ?? 1
    for (let i = 0; i < workersCount; i++) {
      const workerId = `worker-${i}`

      for (let j = 0; j < 10; j++) {
        const workerELU = elu ?? randomFloat(minELU, maxELU)
        const workerHealthInfo = generateHealthInfo({
          id: workerId,
          applicationId,
          elu: workerELU,
          heapUsed
        })
        healthInfo.push(workerHealthInfo)
      }
    }

    appsWorkersInfo[applicationId] = workersCount
  }

  return { healthInfo, appsWorkersInfo }
}

function generateHealthInfo (options = {}) {
  return {
    workerId: options.id ?? 'worker-1',
    applicationId: options.applicationId ?? 'app-1',
    elu: options.elu ?? 0.1,
    heapUsed: options.heapUsed ?? 1000
  }
}
