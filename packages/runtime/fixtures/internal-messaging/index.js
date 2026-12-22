import { getCache, getCacheModule, getMessaging, getSharedContext, registerCloseCallback } from '@platformatic/globals'

export default async function (app) {
  const messaging = getMessaging()
  messaging.handle('echo', data => data)

  let manual
  app.post('/cache/:command', async request => {
    const { command } = request.params
    const { options } = request.body
    try {
      if (command === 'module') {
        const module = getCacheModule()
        return {
          memory: typeof module.createMemoryCache,
          worker: typeof module.createWorkerCache,
          server: typeof module.createWorkerServer,
          shared: options?.shared ? (await getCache()) instanceof module.WorkerCache : undefined
        }
      }

      if (command === 'manual') {
        if (!manual) {
          manual = getCacheModule().createMemoryCache({ ttl: 5000 })
          registerCloseCallback(manual)
          await manual.set('key', 42)
        }

        return { id: manual.id, status: manual.status, value: (await manual.get('key'))?.value }
      }

      if (command === 'close') {
        const client = await getCache()
        await client.close()
        return {}
      }

      const result = await getCache(options)
      if (result?.id) {
        return { id: result.id, status: result.status, value: (await result.get('key'))?.value }
      }

      return {}
    } catch (error) {
      return { code: error.code }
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
