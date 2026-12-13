import assert from 'node:assert/strict'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { create } from '../index.js'
import { createWebsocketApplication } from './helper.js'

async function setup (t, { ws, custom } = {}, wsServerOptions = {}) {
  const { application, wsServer } = await createWebsocketApplication(t, wsServerOptions)
  const port = application.address().port

  const gateway = await create(
    resolve(import.meta.dirname, '..'),
    {
      server: { hostname: '127.0.0.1', port: 0, logger: { level: 'silent' } },
      gateway: {
        applications: [
          {
            id: 'to-ws',
            proxy: {
              prefix: '/',
              upstream: `http://127.0.0.1:${port}`,
              ws: { upstream: `ws://127.0.0.1:${port}`, ...ws },
              ...(custom
                ? { custom: { path: resolve(import.meta.dirname, 'proxy/fixtures/ws-rewrite-request-headers.js'), options: custom } }
                : {})
            }
          }
        ]
      },
      watch: false
    },
    { isStandalone: true, isEntrypoint: true }
  )
  t.after(() => gateway.stop())
  await gateway.init()
  const url = await gateway.start({ listen: true })

  return { wsServer, url: url.replace('http://', 'ws://') }
}

async function upgradeHeaders (t, options, clientHeaders) {
  const { wsServer, url } = await setup(t, options)
  const received = Promise.withResolvers()
  wsServer.on('connection', (_socket, request) => received.resolve(request.headers))

  const client = new WebSocket(url, { headers: clientHeaders })
  t.after(() => client.terminate())
  await once(client, 'open')
  return received.promise
}

const clientHeaders = { authorization: 'Bearer token', cookie: 'session=abc', 'x-custom': 'custom' }

test('a websocket upgrade forwards the headers of the request to the upstream by default', async t => {
  const headers = await upgradeHeaders(t, {}, clientHeaders)
  assert.equal(headers.cookie, 'session=abc')
  assert.equal(headers.authorization, 'Bearer token')
  assert.equal(headers['x-custom'], 'custom')
  assert.equal(headers['x-from-gateway'], undefined)
})

test('wsRewriteRequestHeaders changes the headers of the websocket upgrade sent to the upstream', async t => {
  const headers = await upgradeHeaders(t, { custom: {} }, clientHeaders)
  assert.equal(headers.cookie, 'session=abc')
  assert.equal(headers['x-custom'], 'custom')
  assert.equal(headers.authorization, undefined)
  assert.equal(headers['x-from-gateway'], 'yes')
})

test('rejects a non-function custom wsRewriteRequestHeaders at startup', async t => {
  await assert.rejects(setup(t, { custom: { invalid: true } }), { code: 'PLT_GATEWAY_INVALID_CUSTOM_HANDLER' })
})

for (const backpressureTimeout of [1000, 'Infinity', '1000']) {
  test(`accepts ws.backpressureTimeout ${JSON.stringify(backpressureTimeout)} and keeps proxying`, async t => {
    const { wsServer, url } = await setup(t, { ws: { backpressureTimeout } })
    wsServer.on('connection', socket => socket.on('message', message => socket.send(message)))

    const client = new WebSocket(url)
    t.after(() => client.terminate())
    const echoed = Promise.withResolvers()
    client.on('message', message => echoed.resolve(message.toString()))
    await once(client, 'open')
    client.send('hello')
    assert.equal(await echoed.promise, 'hello')
  })
}

for (const backpressureTimeout of [0, -1, 'soon']) {
  test(`rejects ws.backpressureTimeout ${JSON.stringify(backpressureTimeout)} at startup`, async t => {
    await assert.rejects(setup(t, { ws: { backpressureTimeout } }))
  })
}

test('ws.backpressureTimeout drops a client that stops reading', async t => {
  const { wsServer, url } = await setup(t, { ws: { backpressureTimeout: 300 } })
  const dropped = Promise.withResolvers()
  wsServer.on('connection', socket => {
    const chunk = 'x'.repeat(1024)
    const pump = () => {
      while (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 1024 * 1024) {
        socket.send(chunk)
      }
      if (socket.readyState === WebSocket.OPEN) {
        setTimeout(pump, 5)
      }
    }
    socket.on('close', () => dropped.resolve())
    socket.on('error', () => {})
    pump()
  })

  const client = new WebSocket(url)
  t.after(() => client.terminate())
  await once(client, 'open')
  // The client never reads, so the link stalls once the buffers on the way are full. It cannot see
  // the close either: the upstream is what shows that the gateway let go of the link. The default
  // of @fastify/http-proxy is 30 seconds.
  client._socket.pause()

  const timer = setTimeout(() => dropped.reject(new Error('the stalled link was not dropped')), 15000)
  t.after(() => clearTimeout(timer))
  await dropped.promise
})
