import core from '@platformatic/db-core'
import fastify from 'fastify'
import { deepEqual, equal } from 'node:assert'
import { test } from 'node:test'
import auth from '../index.js'
import { clear, connInfo, createBasicPages } from './helper.js'

async function buildApp (t, authOpts, { subscriptions = false, plugin } = {}) {
  const app = fastify()
  app.register(core, {
    ...connInfo,
    subscriptions,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(auth, {
    jwt: { secret: 'supersecret' },
    roleKey: 'X-PLATFORMATIC-ROLE',
    anonymousRole: 'anonymous',
    ...authOpts
  })
  if (plugin) {
    app.register(plugin)
  }
  t.after(() => app.close())
  await app.ready()
  return app
}

async function seed (app, rows) {
  // No ctx: authorization is skipped
  await app.platformatic.entities.page.insertMany({ inputs: rows })
}

function bearer (token) {
  return { Authorization: `Bearer ${token}` }
}

test('a check with several operators applies all of them', async t => {
  const app = await buildApp(t, {
    rules: [{ role: 'user', entity: 'page', find: { checks: { id: { gt: 'X-MIN-ID', lt: 'X-MAX-ID' } } } }]
  })
  await seed(app, [1, 2, 3, 4, 5].map(i => ({ title: `p${i}`, userId: i })))
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-ROLE': 'user', 'X-MIN-ID': 1, 'X-MAX-ID': 3 })

  const res = await app.inject({ method: 'GET', url: '/pages?fields=id', headers: bearer(token) })
  equal(res.statusCode, 200)
  deepEqual(res.json(), [{ id: 2 }])
})
