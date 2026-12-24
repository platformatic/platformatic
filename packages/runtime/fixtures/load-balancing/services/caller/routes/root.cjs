'use strict'

const { request } = require('undici')

async function worker (path) {
  const { body } = await request(`http://target.plt.local${path}`)
  const { worker } = await body.json()
  return worker
}

module.exports = async function (fastify) {
  // Keeps one worker of the target waiting on a slow request and reports which
  // workers served the requests sent in the meantime, one at a time.
  fastify.get('/spread', async req => {
    const slow = worker('/slow')
    const workers = []

    for (let i = 0; i < Number(req.query.count); i++) {
      workers.push(await worker('/whoami'))
    }

    return { slow: await slow, workers }
  })
}
