'use strict'

const { setTimeout: sleep } = require('node:timers/promises')
const { getWorkerId } = require('@platformatic/globals')

module.exports = async function (fastify) {
  fastify.get('/whoami', async () => {
    return { worker: getWorkerId() }
  })

  fastify.get('/slow', async () => {
    await sleep(2000)
    return { worker: getWorkerId() }
  })
}
