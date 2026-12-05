export default async function (app) {
  // Like an authentication hook: replaces what the client sent with what the gateway verified.
  app.addHook('onRequest', async request => {
    request.headers['x-principal'] = 'from-the-hook'
    request.headers['x-hook-only'] = 'set'
  })
}
