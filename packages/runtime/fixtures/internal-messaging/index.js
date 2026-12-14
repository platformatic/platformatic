import { getMessaging } from '@platformatic/globals'

export default async function (app) {
  const messaging = getMessaging()
  messaging.handle('echo', data => data)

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
