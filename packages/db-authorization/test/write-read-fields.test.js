import core from '@platformatic/db-core'
import fastify from 'fastify'
import { deepEqual, equal } from 'node:assert'
import { test } from 'node:test'
import auth from '../index.js'
import { clear, connInfo, createBasicPages } from './helper.js'

// userId is hidden by the find rule, but can be written
const rules = [{
  role: 'user',
  entity: 'page',
  find: { fields: ['id', 'title'] },
  save: true,
  delete: true,
  updateMany: true
}]

async function buildApp (t) {
  const app = fastify()
  app.register(core, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(auth, { jwt: { secret: 'supersecret' }, roleKey: 'X-PLATFORMATIC-ROLE', anonymousRole: 'anonymous', rules })
  t.after(() => app.close())
  await app.ready()
  // No ctx: authorization is skipped
  await app.platformatic.entities.page.insertMany({ inputs: [{ title: 'one', userId: 42 }, { title: 'two', userId: 43 }] })
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-ROLE': 'user' })
  return { app, headers: { Authorization: `Bearer ${token}` } }
}

async function graphql (app, headers, query) {
  const res = await app.inject({ method: 'POST', url: '/graphql', headers, body: { query } })
  return res.json()
}

test('insert and save do not return the fields hidden by the find rule', async t => {
  const { app, headers } = await buildApp(t)

  {
    const res = await app.inject({ method: 'POST', url: '/pages?fields=id,userId', headers, body: { title: 'three', userId: 44 } })
    equal(res.statusCode, 403, res.body)
    equal(res.json().code, 'PLT_DB_AUTH_FIELD_UNAUTHORIZED')
  }
  {
    const res = await app.inject({ method: 'POST', url: '/pages?fields=id,title', headers, body: { title: 'three', userId: 44 } })
    equal(res.statusCode, 200, res.body)
    deepEqual(res.json(), { id: 3, title: 'three' })
  }
  {
    const res = await graphql(app, headers, 'mutation { insertPages(inputs: [{ title: "four", userId: 45 }]) { id userId } }')
    equal(res.errors[0].message, 'field not allowed: userId')
  }
  {
    const res = await graphql(app, headers, 'mutation { savePage(input: { title: "four", userId: 45 }) { id userId } }')
    equal(res.errors[0].message, 'field not allowed: userId')
  }
})

test('updateMany does not return or filter on the fields hidden by the find rule', async t => {
  const { app, headers } = await buildApp(t)

  for (const url of ['/pages?where.id.eq=1&fields=id,userId', '/pages?where.userId.eq=42&fields=id,title']) {
    const res = await app.inject({ method: 'PUT', url, headers, body: { title: 'one' } })
    equal(res.statusCode, 403, url)
    equal(res.json().code, 'PLT_DB_AUTH_FIELD_UNAUTHORIZED', url)
  }
  {
    const res = await app.inject({ method: 'PUT', url: '/pages?where.id.eq=1&fields=id,title', headers, body: { title: 'uno' } })
    equal(res.statusCode, 200, res.body)
    deepEqual(res.json(), [{ id: 1, title: 'uno' }])
  }
})

test('delete does not return or filter on the fields hidden by the find rule', async t => {
  const { app, headers } = await buildApp(t)

  {
    const res = await graphql(app, headers, 'mutation { deletePages(where: { id: { eq: 1 } }) { id userId } }')
    equal(res.errors[0].message, 'field not allowed: userId')
  }
  {
    const res = await graphql(app, headers, 'mutation { deletePages(where: { userId: { eq: 42 } }) { id } }')
    equal(res.errors[0].message, 'field not allowed: userId')
  }
  {
    const res = await app.inject({ method: 'DELETE', url: '/pages/1?fields=id,userId', headers })
    equal(res.statusCode, 403, res.body)
  }
  deepEqual(await app.platformatic.entities.page.find({ fields: ['id'] }), [{ id: 1 }, { id: 2 }], 'nothing was deleted')

  const res = await graphql(app, headers, 'mutation { deletePages(where: { id: { eq: 1 } }) { id title } }')
  deepEqual(res, { data: { deletePages: [{ id: '1', title: 'one' }] } })
})
