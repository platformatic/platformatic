import { createCache, deleteCache, getCache, getCaches, getMessaging, getSharedContext } from '@platformatic/globals'

export default async function (app) {
  const messaging = getMessaging()
  messaging.handle('echo', data => data)

  const operations = { createCache, deleteCache, getCache, getCaches }
  let observed
  app.post('/cache/:command', async request => {
    const { command } = request.params
    const { name, options } = request.body
    try {
      if (command === 'observe') {
        observed = await getCache(name)
      }
      if (command === 'observe' || command === 'status') {
        return { id: observed.id, status: observed.status }
      }

      if (command === 'close') {
        const client = await getCache(name)
        await client.close()
        return {}
      }

      const result = Object.hasOwn(operations, command)
        ? await operations[command](name, options)
        : await messaging.send('watt:cache', command, request.body)
      if (result?.id) {
        return { id: result.id, status: result.status, value: (await result.get('key'))?.value }
      }
      return { result }
    } catch (error) {
      if (Object.hasOwn(operations, command)) {
        return { code: error.code }
      }
      return { code: error.handlerErrorCode ?? error.code, message: error.message }
    }
  })

  app.post('/:target/context', async request => {
    const internal = await messaging.send(request.params.target, 'context', request.body)
    return { internal, public: await getSharedContext().get() }
  })

  app.get('/:target', async request => {
    const { target } = request.params
    const response = await messaging.send(target, 'roundtrip', 'hello', { affinity: request.query.affinity })
    messaging.notify(target, 'notify')
    return {
      response,
      applications: Object.keys(messaging.getWorkers()),
      workers: messaging.getWorkers(target),
      affinity: messaging.getWorkerForAffinity(target, 'test')
    }
  })
}
