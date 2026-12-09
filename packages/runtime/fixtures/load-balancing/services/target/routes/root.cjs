'use strict'

const { setTimeout: sleep } = require('node:timers/promises')

module.exports = async function (fastify) {
  fastify.get('/whoami', async () => {
    return { worker: globalThis.platformatic.workerId }
  })

  fastify.get('/slow', async () => {
    await sleep(2000)
    return { worker: globalThis.platformatic.workerId }
  })
}
