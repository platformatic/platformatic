'use strict'

module.exports = async function (fastify) {
  let interval = null

  function stop () {
    clearInterval(interval)
    interval = null
  }

  // Keeps the event loop busy for most of the time without blocking it for long
  fastify.post('/busy/on', async () => {
    if (!interval) {
      interval = setInterval(() => {
        const end = performance.now() + 45
        while (performance.now() < end) {
          // Spin
        }
      }, 50)
    }

    return { ok: true }
  })

  fastify.post('/busy/off', async () => {
    stop()
    return { ok: true }
  })

  fastify.addHook('onClose', async () => {
    stop()
  })
}
