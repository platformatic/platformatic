export default function (options) {
  if (options.invalid) {
    return { wsRewriteRequestHeaders: 'not a function' }
  }

  return {
    // Drops the authorization header that the gateway forwards from the upgrade request
    // and adds a header of the gateway.
    wsRewriteRequestHeaders (headers) {
      const { authorization, ...rest } = headers
      return { ...rest, 'x-from-gateway': 'yes' }
    }
  }
}
