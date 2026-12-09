export default function (options) {
  if (options.invalid) {
    return { wsRewriteRequestHeaders: 'not a function' }
  }

  return {
    // Forwards the authorization header of the upgrade request along with the cookie
    // that @fastify/http-proxy sends on its own, and adds a header of the gateway.
    wsRewriteRequestHeaders (headers, request) {
      return {
        ...headers,
        ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
        authorization: request.headers.authorization,
        'x-from-gateway': 'yes'
      }
    }
  }
}
