export default async function (app) {
  app.get('/target', async request => ({ traceparent: request.headers.traceparent }))
}
