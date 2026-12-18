import { ServerResponse } from 'node:http'

// NestJS >= 12.7 (nestjs/nest#18816) makes Express responses close their
// connection while the application shuts down. To do so, it replaces
// `writeHead` on the Express response prototype with a wrapper that calls the
// `writeHead` it found there when the application was created.
//
// When the application runs inside a composer, requests reach it through
// light-my-request, which inserts its own prototype (with its own `writeHead`)
// below the Express response prototype. The wrapper then calls the original
// `writeHead` directly and skips the one of light-my-request, which never sees
// the response start and fails streamed injections (used by the composer) with
// "response destroyed before completion".
//
// This function replaces the NestJS wrapper with one that keeps the same
// shutdown behavior but delegates to the `writeHead` currently next in the
// prototype chain, so light-my-request is honored. On NestJS versions that do
// not install such a wrapper, it does nothing.

const nestExpressShuttingDown = 'nestjs.express.shuttingDown'

function isShuttingDown (server) {
  if (!server) {
    return false
  }

  // The flag is stored under a symbol private to @nestjs/platform-express,
  // which is looked up by its description.
  for (const symbol of Object.getOwnPropertySymbols(server)) {
    if (symbol.description === nestExpressShuttingDown) {
      return server[symbol] === true
    }
  }

  return false
}

const originalWriteHead = ServerResponse.prototype.writeHead

export function fixExpressWriteHeadForLightMyRequest (expressInstance) {
  const response = expressInstance?.response

  // NestJS < 12.7 does not touch `writeHead`, so it is not an own property.
  if (!response || !Object.hasOwn(response, 'writeHead')) {
    return
  }

  const nestWriteHead = response.writeHead

  function writeHead (...args) {
    if (isShuttingDown(this.socket?.server)) {
      this.shouldKeepAlive = false
    }

    // Responses created by light-my-request must go through the `writeHead`
    // currently next in the prototype chain, looked up on every call because
    // light-my-request patches the chain only when it injects a request.
    if (this.isLightMyRequest === true) {
      return Object.getPrototypeOf(response).writeHead.apply(this, args)
    }

    // Real responses keep using the original `writeHead`, as the NestJS
    // wrapper did: once light-my-request has patched the prototype chain, the
    // next `writeHead` is the one of light-my-request, which only works on its
    // own responses.
    return originalWriteHead.apply(this, args)
  }

  // Only replace the wrapper installed by NestJS, identified by the
  // `shouldKeepAlive` flag it sets, so that any other customization is left
  // untouched.
  if (!nestWriteHead.toString().includes('shouldKeepAlive')) {
    return
  }

  response.writeHead = writeHead
}
