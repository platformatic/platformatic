import assert from 'node:assert/strict'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import {
  createFromConfig,
  createGatewayInRuntime,
  createGraphqlApplication,
  createWebsocketApplication,
  REFRESH_TIMEOUT
} from '../helper.js'

// The hook's plugin is not encapsulated, so that it runs on the upgrade of the gateway's own routes.
const hook = { path: resolve(import.meta.dirname, '../proxy/fixtures/ws-request-hook.js'), encapsulate: false }

const TIMEOUT = 10000

function withTimeout (promise, what) {
  return Promise.race([
    promise,
    sleep(TIMEOUT).then(() => {
      throw new Error(`timeout: ${what}`)
    })
  ])
}

// A client of the graphql-transport-ws protocol, which is what the gateway speaks to its clients:
// `next()` is the next message of the server, `{ type: 'close', code }` when it closes the socket.
async function openSubscription (origin, query, { headers, payload, path = '/graphql' } = {}) {
  const socket = new WebSocket(`${origin.replace('http://', 'ws://')}${path}`, 'graphql-transport-ws', { headers })
  const messages = []
  let wake

  const push = message => {
    messages.push(message)
    wake?.()
  }
  socket.on('message', data => push(JSON.parse(data.toString())))
  socket.on('close', code => push({ type: 'close', code }))
  socket.on('error', error => push({ type: 'error', error }))

  async function next () {
    while (messages.length === 0) {
      await withTimeout(new Promise(resolve => (wake = resolve)), 'a message of the gateway')
    }
    return messages.shift()
  }

  await withTimeout(once(socket, 'open'), 'the socket to open')
  socket.send(JSON.stringify({ type: 'connection_init', payload }))
  assert.equal((await next()).type, 'connection_ack')
  socket.send(JSON.stringify({ id: '1', type: 'subscribe', payload: { query } }))

  return { socket, next }
}

async function createSubscriptionApplication (t, { schema, resolvers, mercurius = {} }) {
  const application = await createGraphqlApplication(t, {
    schema,
    resolvers,
    mercurius: { subscription: true, ...mercurius }
  })
  const origin = await application.listen()
  return { application, origin }
}

const counterSchema = `
  type Query {
    ping: String
  }

  type Subscription {
    counter: Int
    caller: String
  }
`

async function createCounterApplication (t) {
  return createSubscriptionApplication(t, {
    schema: counterSchema,
    resolvers: {
      Query: { ping: () => 'pong' },
      Subscription: {
        counter: {
          subscribe: async function * () {
            yield { counter: 1 }
            yield { counter: 2 }
          }
        },
        caller: {
          // what the subgraph received of the upgrade of the gateway
          subscribe: async function * (_, args, context) {
            const { 'x-principal': principal, 'x-from-the-client': fromTheClient, 'x-from-the-payload': fromThePayload, authorization } =
              context.request.headers
            yield { caller: JSON.stringify({ principal, fromTheClient, fromThePayload, authorization }) }
          }
        }
      }
    }
  })
}

test('should compose the subscriptions of a GraphQL application and serve them over WebSocket', async t => {
  const { origin } = await createCounterApplication(t)

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'counter', origin, graphql: true }],
      graphql: { subscriptions: true }
    }
  })
  const gatewayOrigin = await gateway.start({ listen: true })

  assert.match(gateway.getApplication().graphqlSupergraph.sdl, /type Subscription \{\n {2}counter: Int\n {2}caller: String\n\}/)

  const { socket, next } = await openSubscription(gatewayOrigin, 'subscription { counter }')
  t.after(() => socket.terminate())

  assert.deepEqual(await next(), { id: '1', type: 'next', payload: { data: { counter: 1 } } })
  assert.deepEqual(await next(), { id: '1', type: 'next', payload: { data: { counter: 2 } } })
  // the application completes its subscription, and so does the gateway
  assert.deepEqual(await next(), { id: '1', type: 'complete', payload: null })
})

test('should not compose the subscriptions of the applications unless graphql.subscriptions is set', async t => {
  const { origin } = await createCounterApplication(t)

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'counter', origin, graphql: true }]
    }
  })
  const gatewayOrigin = await gateway.start({ listen: true })

  // no field of the Subscription type is resolved, and no subscription is served at /graphql
  assert.equal(gateway.getApplication().graphqlSupergraph.resolvers.Subscription, undefined)

  const client = new WebSocket(`${gatewayOrigin.replace('http://', 'ws://')}/graphql`, 'graphql-transport-ws')
  client.on('error', () => {})
  const [request, response] = await withTimeout(once(client, 'unexpected-response'), 'the upgrade to be refused')
  assert.ok(response.statusCode >= 400)
  response.destroy()
  request.destroy()
})

test('should send the subgraph the headers the gateway set on the upgrade', async t => {
  const { origin } = await createCounterApplication(t)

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'counter', origin, graphql: true }],
      graphql: { subscriptions: true }
    },
    plugins: { paths: [hook] }
  })
  const gatewayOrigin = await gateway.start({ listen: true })

  const { socket, next } = await openSubscription(gatewayOrigin, 'subscription { caller }', {
    headers: { 'x-principal': 'forged-by-the-client', 'x-from-the-client': 'kept', authorization: 'Bearer token' }
  })
  t.after(() => socket.terminate())

  const { payload } = await next()
  assert.deepEqual(JSON.parse(payload.data.caller), {
    // as for a query, what the hook of the gateway set replaces what the client sent
    principal: 'from-the-hook',
    fromTheClient: 'kept',
    authorization: 'Bearer token'
  })
})

test('should send the subgraph the headers of the upgrade as the gateway left them, never the connection_init payload', async t => {
  const { origin } = await createCounterApplication(t)

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'counter', origin, graphql: true }],
      graphql: { subscriptions: true }
    },
    plugins: { paths: [hook] }
  })
  const gatewayOrigin = await gateway.start({ listen: true })

  // Mercurius adds the keys of the payload that the request does not have yet to its headers when the client
  // subscribes: the one the hook sets is the hook's, the others are not headers of the upgrade at all.
  const { socket, next } = await openSubscription(gatewayOrigin, 'subscription { caller }', {
    headers: { 'x-from-the-client': 'kept' },
    payload: { 'x-principal': 'forged-by-the-payload', 'x-from-the-payload': 'forged', 'x-from-the-client': 'forged' }
  })
  t.after(() => socket.terminate())

  const { payload } = await next()
  assert.deepEqual(JSON.parse(payload.data.caller), {
    principal: 'from-the-hook',
    fromTheClient: 'kept'
  })
})

test('should not send the subgraph a header that the gateway did not set from the connection_init payload', async t => {
  const { origin } = await createCounterApplication(t)

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'counter', origin, graphql: true }],
      graphql: { subscriptions: true }
    }
  })
  const gatewayOrigin = await gateway.start({ listen: true })

  const { socket, next } = await openSubscription(gatewayOrigin, 'subscription { caller }', {
    payload: { 'x-principal': 'forged-by-the-payload', 'x-from-the-payload': 'forged' }
  })
  t.after(() => socket.terminate())

  const { payload } = await next()
  assert.deepEqual(JSON.parse(payload.data.caller), {})
})

test('should send the subgraph no header of the client when the supergraph it serves has no subscription context', async t => {
  const { origin } = await createCounterApplication(t)

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'counter', origin, graphql: true }],
      graphql: { subscriptions: true }
    },
    plugins: { paths: [hook] }
  })
  const gatewayOrigin = await gateway.start({ listen: true })
  // As a supergraph composed of no application is, at a start when none answered: it has no composer to give
  // the context of a connection, and the raw headers of the upgrade are never sent in its place.
  const app = gateway.getApplication()
  app.graphqlSupergraph = { ...app.graphqlSupergraph, subscriptionContext: undefined }

  const { socket, next } = await openSubscription(gatewayOrigin, 'subscription { caller }', {
    headers: { 'x-principal': 'forged-by-the-client', 'x-from-the-client': 'dropped' }
  })
  t.after(() => socket.terminate())

  const { payload } = await next()
  assert.deepEqual(JSON.parse(payload.data.caller), {})
})

test('should close the subscription of the application when the client closes its own', async t => {
  let subscribed
  let closed
  const subscribedPromise = new Promise(resolve => (subscribed = resolve))
  const closedPromise = new Promise(resolve => (closed = resolve))

  const { origin } = await createSubscriptionApplication(t, {
    schema: counterSchema,
    resolvers: {
      Subscription: {
        counter: {
          subscribe: async () => {
            subscribed()
            return {
              [Symbol.asyncIterator] () {
                return this
              },
              next: () => new Promise(() => {}),
              return: async () => {
                closed()
                return { done: true, value: undefined }
              }
            }
          }
        }
      }
    }
  })

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'counter', origin, graphql: true }],
      graphql: { subscriptions: true }
    }
  })
  const gatewayOrigin = await gateway.start({ listen: true })

  const { socket, next } = await openSubscription(gatewayOrigin, 'subscription { counter }')
  t.after(() => socket.terminate())
  await withTimeout(subscribedPromise, 'the application to be subscribed to')

  // the client unsubscribes, and then it disconnects
  socket.send(JSON.stringify({ id: '1', type: 'complete', payload: null }))
  await withTimeout(closedPromise, 'the subscription of the application to be closed')

  socket.close()
  assert.equal((await next()).type, 'close')
})

test('should serve the subscriptions along with the WebSockets it proxies', async t => {
  const { origin } = await createCounterApplication(t)
  const { application: echo, wsServer } = await createWebsocketApplication(t)
  wsServer.on('connection', socket => {
    socket.on('message', message => socket.send(message))
  })

  for (const prefix of ['/echo', '/']) {
    const gateway = await createFromConfig(t, {
      server: { logger: { level: 'fatal' } },
      gateway: {
        applications: [
          { id: 'counter', origin, graphql: true },
          {
            id: 'echo',
            origin: `http://127.0.0.1:${echo.address().port}`,
            proxy: { prefix, ws: { upstream: `ws://127.0.0.1:${echo.address().port}` } }
          }
        ],
        graphql: { subscriptions: true }
      }
    })
    const gatewayOrigin = await gateway.start({ listen: true })

    const { socket, next } = await openSubscription(gatewayOrigin, 'subscription { counter }')
    assert.deepEqual(await next(), { id: '1', type: 'next', payload: { data: { counter: 1 } } })
    socket.terminate()

    const client = new WebSocket(`${gatewayOrigin.replace('http://', 'ws://')}${prefix === '/' ? '/' : '/echo/'}`)
    await withTimeout(once(client, 'open'), `the proxy of ${prefix} to open`)
    client.send('hello')
    const [message] = await withTimeout(once(client, 'message'), `the proxy of ${prefix} to echo`)
    assert.equal(message.toString(), 'hello')
    client.close()
    await once(client, 'close')

    await gateway.stop()
  }
})

test('should compose a GraphQL application of the runtime over its TCP address', async t => {
  const runtime = await createGatewayInRuntime(
    t,
    'gateway-graphql-subscriptions',
    {
      gateway: {
        applications: [{ id: 'counter', graphql: true }],
        graphql: { subscriptions: true },
        refreshTimeout: REFRESH_TIMEOUT
      }
    },
    [
      {
        id: 'counter',
        path: resolve(import.meta.dirname, 'fixtures/subscriptions-service'),
        websocket: true
      }
    ]
  )

  const address = await runtime.start()

  const { socket, next } = await openSubscription(address, 'subscription { counter }')
  t.after(() => socket.terminate())
  assert.deepEqual(await next(), { id: '1', type: 'next', payload: { data: { counter: 1 } } })
  assert.deepEqual(await next(), { id: '1', type: 'next', payload: { data: { counter: 2 } } })
  assert.deepEqual(await next(), { id: '1', type: 'complete', payload: null })

  // the TCP port of the application is a new one once it restarts, the subscription is opened at it
  await runtime.restartApplication('counter')
  const deadline = Date.now() + TIMEOUT
  for (;;) {
    try {
      const again = await openSubscription(address, 'subscription { counter }')
      t.after(() => again.socket.terminate())
      assert.deepEqual(await again.next(), { id: '1', type: 'next', payload: { data: { counter: 1 } } })
      break
    } catch (error) {
      if (Date.now() > deadline) {
        throw error
      }
      await sleep(200)
    }
  }
})

test('should not start when the subscriptions of an application that has no TCP address are composed', async t => {
  const runtime = await createGatewayInRuntime(
    t,
    'gateway-graphql-subscriptions-mesh-only',
    {
      gateway: {
        applications: [{ id: 'counter', graphql: true }],
        graphql: { subscriptions: true },
        refreshTimeout: REFRESH_TIMEOUT
      }
    },
    [
      {
        id: 'counter',
        path: resolve(import.meta.dirname, 'fixtures/subscriptions-service')
      }
    ]
  )

  await assert.rejects(runtime.start(), error => {
    const cause = error.cause ?? error
    assert.match(String(cause.code ?? error.code ?? error.message), /PLT_GATEWAY_GRAPHQL_SUBSCRIPTION_NO_TCP_UPSTREAM/)
    return true
  })
})
