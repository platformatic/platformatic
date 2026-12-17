import core from '@platformatic/db-core'
import { on } from 'node:events'
import fastify from 'fastify'
import { randomUUID } from 'node:crypto'
import { deepEqual, equal } from 'node:assert'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket, { createWebSocketStream } from 'ws'
import auth from '../index.js'
import { clear, connInfo, createBasicPages } from './helper.js'

const tenantRules = [
  {
    role: 'user',
    entity: 'page',
    find: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
    delete: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
    defaults: { userId: 'X-PLATFORMATIC-USER-ID' },
    save: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } }
  },
  {
    role: 'guest',
    entity: 'page',
    find: false,
    delete: false,
    save: false
  },
  {
    role: 'anonymous',
    entity: 'page',
    find: false,
    delete: false,
    save: false
  }
]

async function createApp (t, rules, opts = {}) {
  const app = fastify()
  app.register(core, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(auth, {
    jwt: { secret: 'supersecret' },
    roleKey: 'X-PLATFORMATIC-ROLE',
    anonymousRole: 'anonymous',
    rules,
    ...opts
  })
  t.after(() => app.close())
  await app.listen({ port: 0 })
  return app
}

async function connect (t, app, payload) {
  const ws = new WebSocket('ws://localhost:' + app.server.address().port + '/graphql', 'graphql-ws')
  const client = createWebSocketStream(ws, { encoding: 'utf8', objectMode: true })
  client.setEncoding('utf8')
  t.after(() => client.destroy())

  const messages = on(client, 'data')
  async function next () {
    const { value } = await messages.next()
    return JSON.parse(value[0])
  }

  client.write(JSON.stringify({ type: 'connection_init', payload }))
  equal((await next()).type, 'connection_ack')

  return {
    next,
    start (id, query) {
      client.write(JSON.stringify({ id, type: 'start', payload: { query } }))
    }
  }
}

async function tokenFor (app, claims) {
  return { authorization: `Bearer ${await app.jwt.sign(claims)}` }
}

async function assertSubscriptionsRejected (subscriber, message = 'operation not allowed') {
  subscriber.start(1, 'subscription { pageSaved { id title } }')
  subscriber.start(2, 'subscription { pageDeleted { id } }')

  const errors = [await subscriber.next(), await subscriber.next()]
  errors.sort((a, b) => a.id - b.id)
  deepEqual(
    errors.map(({ id, type, payload }) => ({ id, type, message: payload[0].message })),
    [
      { id: 1, type: 'error', message },
      { id: 2, type: 'error', message }
    ]
  )
}

async function createPage (app, headers) {
  const res = await app.inject({ method: 'POST', url: '/pages', headers, body: { title: 'Hello' } })
  equal(res.statusCode, 200, 'POST /pages status code')
  return res.json().id
}

async function deletePage (app, headers, id) {
  const res = await app.inject({ method: 'DELETE', url: `/pages/${id}`, headers })
  equal(res.statusCode, 200, 'DELETE /pages status code')
}

// The graphql-ws protocol does not acknowledge a subscription, give it time to be registered
const waitForSubscriptions = () => sleep(300)

test('a role whose find rule is false cannot subscribe', async t => {
  const app = await createApp(t, [
    { role: 'user', entity: 'page', find: true, delete: true, save: true },
    { role: 'anonymous', entity: 'page', find: false, delete: false, save: false }
  ])

  await assertSubscriptionsRejected(await connect(t, app, {}))
})

test('a role without a rule for the entity cannot subscribe', async t => {
  const app = await createApp(t, [{ role: 'user', entity: 'page', find: true, delete: true, save: true }])

  await assertSubscriptionsRejected(await connect(t, app, await tokenFor(app, { 'X-PLATFORMATIC-ROLE': 'other' })))
})

test('a role whose find rule is false cannot subscribe when other roles have checks', async t => {
  const app = await createApp(t, tenantRules)

  await assertSubscriptionsRejected(await connect(t, app, await tokenFor(app, { 'X-PLATFORMATIC-ROLE': 'guest' })))
  await assertSubscriptionsRejected(await connect(t, app, {}))
})

test('a user without the value checked by its find rule cannot subscribe to the events of every user', async t => {
  const app = await createApp(t, tenantRules)

  await assertSubscriptionsRejected(await connect(t, app, await tokenFor(app, { 'X-PLATFORMATIC-ROLE': 'user' })))
  await assertSubscriptionsRejected(
    await connect(t, app, await tokenFor(app, { 'X-PLATFORMATIC-ROLE': 'user', 'X-PLATFORMATIC-USER-ID': '' }))
  )
})

test('the value checked by a find rule cannot carry topic wildcards or separators', async t => {
  const app = await createApp(t, tenantRules)

  for (const value of ['+', '#', '42/#', 'a+b']) {
    await assertSubscriptionsRejected(
      await connect(t, app, await tokenFor(app, { 'X-PLATFORMATIC-ROLE': 'user', 'X-PLATFORMATIC-USER-ID': value }))
    )
  }
})

test('a user receives the events of its own rows, including when the checked value is 0', async t => {
  const app = await createApp(t, tenantRules)

  for (const userId of [42, 0]) {
    const headers = await tokenFor(app, { 'X-PLATFORMATIC-ROLE': 'user', 'X-PLATFORMATIC-USER-ID': userId })
    const subscriber = await connect(t, app, headers)
    subscriber.start(1, 'subscription { pageSaved { id title userId } }')
    subscriber.start(2, 'subscription { pageDeleted { id } }')
    await waitForSubscriptions()

    const id = await createPage(app, headers)
    deepEqual(await subscriber.next(), {
      id: 1,
      type: 'data',
      payload: { data: { pageSaved: { id: String(id), title: 'Hello', userId } } }
    })

    await deletePage(app, headers, id)
    deepEqual(await subscriber.next(), {
      id: 2,
      type: 'data',
      payload: { data: { pageDeleted: { id: String(id) } } }
    })
  }
})

test('a role whose find rule has no checks receives the events of every user', async t => {
  const adminSecret = randomUUID()
  const app = await createApp(t, tenantRules, { adminSecret })

  const subscriber = await connect(t, app, { 'x-platformatic-admin-secret': adminSecret })
  subscriber.start(2, 'subscription { pageDeleted { id } }')
  await waitForSubscriptions()

  const owner = await tokenFor(app, { 'X-PLATFORMATIC-ROLE': 'user', 'X-PLATFORMATIC-USER-ID': 42 })
  const id = await createPage(app, owner)
  await deletePage(app, owner, id)

  deepEqual(await subscriber.next(), {
    id: 2,
    type: 'data',
    payload: { data: { pageDeleted: { id: String(id) } } }
  })
})

test('deleted events require the primary key to be a readable field', async t => {
  const app = await createApp(t, [
    { role: 'anonymous', entity: 'page', find: { fields: ['title'] }, delete: false, save: false }
  ])

  const subscriber = await connect(t, app, {})
  subscriber.start(2, 'subscription { pageDeleted { id } }')
  const { id, type, payload } = await subscriber.next()
  deepEqual({ id, type, message: payload[0].message }, { id: 2, type: 'error', message: 'field not allowed: id' })
})

test('deleted events cannot be authorized by a find rule written as code', async t => {
  const app = await createApp(t, [
    {
      role: 'anonymous',
      entity: 'page',
      async find ({ where }) {
        return { ...where, userId: { eq: 42 } }
      },
      delete: false,
      save: false
    }
  ])

  const subscriber = await connect(t, app, {})
  subscriber.start(2, 'subscription { pageDeleted { id } }')
  const { id, type, payload } = await subscriber.next()
  deepEqual({ id, type, message: payload[0].message }, { id: 2, type: 'error', message: 'operation not allowed' })
})
