import core from '@platformatic/db-core'
import fastify from 'fastify'
import { equal } from 'node:assert'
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

const ownPagesRule = {
  role: 'user',
  entity: 'page',
  find: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
  save: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
  updateMany: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
  delete: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } }
}

test('a check on a missing or null user property does not match rows', async t => {
  const app = await buildApp(t, { rules: [ownPagesRule] })
  await seed(app, [{ title: 'orphan', userId: null }, { title: 'mine', userId: 42 }])

  for (const claims of [{ 'X-PLATFORMATIC-USER-ID': null }, {}]) {
    const token = await app.jwt.sign({ 'X-PLATFORMATIC-ROLE': 'user', ...claims })
    const res = await app.inject({ method: 'GET', url: '/pages', headers: bearer(token) })
    equal(res.statusCode, 403, `GET /pages with ${JSON.stringify(claims)}`)

    const del = await app.inject({ method: 'DELETE', url: '/pages/1', headers: bearer(token) })
    equal(del.statusCode, 403, `DELETE /pages/1 with ${JSON.stringify(claims)}`)
  }

  equal((await app.platformatic.entities.page.find({})).length, 2)
})

test('anonymous users cannot read with rules with checks', async t => {
  const app = await buildApp(t, { rules: [{ ...ownPagesRule, role: 'anonymous' }] })
  await seed(app, [{ title: 'orphan', userId: null }])

  const res = await app.inject({ method: 'GET', url: '/pages' })
  equal(res.statusCode, 403)

  const count = await app.inject({ method: 'POST', url: '/graphql', body: { query: '{ countPages { total } }' } })
  equal(count.json().errors[0].message, 'operation not allowed')
})
