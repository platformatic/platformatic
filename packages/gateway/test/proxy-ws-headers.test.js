import assert from 'assert/strict'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { createFromConfig, createWebsocketApplication } from './helper.js'

// The hook's plugin is not encapsulated, so that it runs on the routes of the proxy.
const hook = { path: resolve(import.meta.dirname, 'proxy/fixtures/ws-request-hook.js'), encapsulate: false }

// Starts a WebSocket upstream that tells each client the headers of its upgrade request,
// and a gateway in front of it. Returns the headers the upstream received for a client
// that connects with `clientHeaders`.
async function upgradeHeaders (t, { proxy, plugins, clientHeaders }) {
  const { application, wsServer } = await createWebsocketApplication(t)
  wsServer.on('connection', (socket, req) => {
    socket.send(JSON.stringify(req.headers))
  })
  const port = application.address().port

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [
        {
          id: 'to-ws',
          proxy: {
            prefix: '/',
            upstream: `http://127.0.0.1:${port}`,
            ws: { upstream: `ws://127.0.0.1:${port}` },
            ...proxy
          }
        }
      ]
    },
    plugins: { paths: plugins ?? [] }
  })

  const gatewayOrigin = await gateway.start({ listen: true })
  const client = new WebSocket(gatewayOrigin.replace('http://', 'ws://'), { headers: clientHeaders })
  t.after(() => client.terminate())

  const [message] = await once(client, 'message')
  return JSON.parse(message.toString())
}

test('should forward the request headers of a WebSocket upgrade to the upstream', async t => {
  const headers = await upgradeHeaders(t, {
    clientHeaders: { cookie: 'session=secret', authorization: 'Bearer token', 'x-from-the-client': 'kept' }
  })

  assert.equal(headers.cookie, 'session=secret')
  assert.equal(headers.authorization, 'Bearer token')
  assert.equal(headers['x-from-the-client'], 'kept')
  assert.equal(headers['x-forwarded-proto'], 'http')
  assert.match(headers['x-forwarded-host'], /^[\d.]+:\d+$/)
  // The WebSocket handshake of the proxy is its own.
  assert.match(headers.host, /^[\d.]+:\d+$/)
  assert.notEqual(headers['sec-websocket-key'], undefined)
})

test('should forward the headers that a hook sets on a WebSocket upgrade', async t => {
  const headers = await upgradeHeaders(t, {
    plugins: [hook],
    clientHeaders: { 'x-principal': 'forged-by-the-client' }
  })

  assert.equal(headers['x-principal'], 'from-the-hook')
  assert.equal(headers['x-hook-only'], 'set')
})

test('should apply proxy.headers to a WebSocket upgrade', async t => {
  const headers = await upgradeHeaders(t, {
    proxy: {
      headers: {
        'X-From-Config': 'config',
        'x-principal': 'from-the-config',
        'x-forwarded-host': 'public.example.com',
        authorization: null
      }
    },
    plugins: [hook],
    clientHeaders: { cookie: 'session=secret', authorization: 'Bearer token' }
  })

  assert.equal(headers['x-from-config'], 'config')
  // proxy.headers go after the hooks, as for an HTTP request.
  assert.equal(headers['x-principal'], 'from-the-config')
  assert.equal(headers['x-hook-only'], 'set')
  assert.equal(headers['x-forwarded-host'], 'public.example.com')
  assert.equal(headers.authorization, undefined)
  assert.equal(headers.cookie, 'session=secret')
})

test('should apply custom.getHeadersOverride to a WebSocket upgrade', async t => {
  const headers = await upgradeHeaders(t, {
    proxy: {
      headers: { 'x-upstream-host': 'from-the-config', cookie: null },
      custom: { path: resolve(import.meta.dirname, 'proxy/fixtures/proxy-headers-override.js') }
    },
    clientHeaders: { cookie: 'session=secret' }
  })

  // The hook's request headers win over proxy.headers, a null of it included.
  assert.equal(headers.cookie, 'session=hook')
  assert.equal(headers['x-upstream-host'], 'from-the-hook')
})
