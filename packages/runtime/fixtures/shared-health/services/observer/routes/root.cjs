'use strict'

const { request } = require('undici')
const { getApplicationsHealth } = require('@platformatic/globals')

module.exports = async function (fastify) {
  const readers = new Map()

  // Reads the health of an application as published by the runtime in the shared memory
  fastify.get('/health/:application', async req => {
    const { application } = req.params

    let reader = readers.get(application)
    if (!reader) {
      reader = await getApplicationsHealth().getReader(application)
      readers.set(application, reader)
    }

    const maxAge = req.query.maxAge ? Number(req.query.maxAge) : undefined
    return { health: reader(maxAge) }
  })

  // Sent to each worker of the target, as the mesh distributes requests in round-robin
  fastify.post('/busy/:state', async req => {
    for (let i = 0; i < 2; i++) {
      await request(`http://target.plt.local/busy/${req.params.state}`, { method: 'POST' })
    }

    return { ok: true }
  })
}
