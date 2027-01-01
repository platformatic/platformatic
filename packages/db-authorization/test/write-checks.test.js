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

const ownPagesRule = {
  role: 'user',
  entity: 'page',
  find: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
  save: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
  updateMany: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } },
  delete: { checks: { userId: 'X-PLATFORMATIC-USER-ID' } }
}

test('save checks: cannot create a page owned by another user', async t => {
  const app = await buildApp(t, { rules: [ownPagesRule] })
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-USER-ID': 42, 'X-PLATFORMATIC-ROLE': 'user' })

  {
    const res = await app.inject({ method: 'POST', url: '/pages', headers: bearer(token), body: { title: 'evil', userId: 43 } })
    equal(res.statusCode, 403, 'POST with a foreign userId')
  }

  {
    const res = await app.inject({ method: 'POST', url: '/pages', headers: bearer(token), body: { title: 'mine', userId: 42 } })
    equal(res.statusCode, 200, 'POST with own userId')
  }

  {
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: bearer(token),
      body: { query: 'mutation { insertPages(inputs: [{ title: "a", userId: 42 }, { title: "b", userId: 43 }]) { id } }' }
    })
    equal(res.json().errors[0].message, 'operation not allowed', 'insertPages with a foreign userId')
  }

  const rows = await app.platformatic.entities.page.find({})
  deepEqual(rows.map(r => r.userId), [42], 'only the own page was created')
})

test('save checks: cannot move an owned page to another user', async t => {
  const app = await buildApp(t, { rules: [ownPagesRule] })
  await seed(app, [{ title: 'mine', userId: 42 }])
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-USER-ID': 42, 'X-PLATFORMATIC-ROLE': 'user' })

  {
    const res = await app.inject({ method: 'PUT', url: '/pages/1', headers: bearer(token), body: { title: 'given away', userId: 43 } })
    equal(res.statusCode, 403, 'PUT changing the owner')
  }

  {
    const res = await app.inject({ method: 'PUT', url: '/pages?where.id.eq=1', headers: bearer(token), body: { title: 'given away', userId: 43 } })
    equal(res.statusCode, 403, 'bulk PUT changing the owner')
  }

  {
    const res = await app.inject({ method: 'PUT', url: '/pages/1', headers: bearer(token), body: { title: 'renamed', userId: 42 } })
    equal(res.statusCode, 200, 'PUT keeping the owner')
  }

  const rows = await app.platformatic.entities.page.find({})
  deepEqual(rows, [{ id: 1, title: 'renamed', userId: 42 }])
})

// A plugin forwarding the body to the entity API: sql-mapper accepts both
// the camelCase field name and the database column name as input keys
async function forwardPlugin (app) {
  app.post('/forward', async (request, reply) => {
    return app.platformatic.entities.page.save({ input: request.body, ctx: { app, reply } })
  })
}

test('defaults cannot be overridden with the database column name', async t => {
  const app = await buildApp(t, {
    rules: [{ role: 'user', entity: 'page', find: true, save: true, defaults: { userId: 'X-PLATFORMATIC-USER-ID' } }]
  }, { plugin: forwardPlugin })
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-USER-ID': 42, 'X-PLATFORMATIC-ROLE': 'user' })

  for (const body of [{ userId: 1, title: 'Hello', user_id: 43 }, { title: 'Hello', user_id: 43 }]) {
    const res = await app.inject({ method: 'POST', url: '/forward', headers: bearer(token), body })
    equal(res.statusCode, 200, res.body)
  }
  const rows = await app.platformatic.entities.page.find({})
  deepEqual(rows.map(r => r.userId), [42, 42], 'the default wins')
})

test('save checks apply to the database column name', async t => {
  const app = await buildApp(t, { rules: [ownPagesRule] }, { plugin: forwardPlugin })
  await seed(app, [{ title: 'mine', userId: 42 }])
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-USER-ID': 42, 'X-PLATFORMATIC-ROLE': 'user' })

  for (const body of [{ title: 'evil', user_id: 43 }, { id: 1, title: 'given away', user_id: 43 }, { id: 1, userId: 42, user_id: 43 }]) {
    const res = await app.inject({ method: 'POST', url: '/forward', headers: bearer(token), body })
    equal(res.statusCode, 403, JSON.stringify(body))
  }
  deepEqual(await app.platformatic.entities.page.find({}), [{ id: 1, title: 'mine', userId: 42 }])
})

test('anonymous users cannot create rows without the checked fields', async t => {
  const app = await buildApp(t, {
    rules: [{ ...ownPagesRule, role: 'anonymous' }, { role: 'anonymous', entity: 'page', defaults: { userId: 'X-PLATFORMATIC-USER-ID' } }]
  })

  const save = await app.inject({ method: 'POST', url: '/pages', body: { title: 'anon' } })
  equal(save.statusCode, 403)
  equal((await app.platformatic.entities.page.find({})).length, 0)
})

test('the insert permission overrides save for new rows', async t => {
  const app = await buildApp(t, {
    rules: [{ role: 'user', entity: 'page', find: true, save: true, insert: false }]
  })
  await seed(app, [{ title: 'existing', userId: 42 }])
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-USER-ID': 42, 'X-PLATFORMATIC-ROLE': 'user' })

  {
    const res = await app.inject({ method: 'POST', url: '/pages', headers: bearer(token), body: { title: 'new' } })
    equal(res.statusCode, 403, 'POST /pages')
  }

  {
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: bearer(token),
      body: { query: 'mutation { insertPages(inputs: [{ title: "a" }]) { id } }' }
    })
    equal(res.json().errors[0].message, 'operation not allowed', 'insertPages')
  }

  {
    const res = await app.inject({ method: 'PUT', url: '/pages/1', headers: bearer(token), body: { title: 'updated' } })
    equal(res.statusCode, 200, 'PUT /pages/1')
  }
})

test('save checks with comparison operators apply to the input', async t => {
  const app = await buildApp(t, {
    rules: [
      {
        role: 'user',
        entity: 'page',
        find: true,
        save: { checks: { userId: { in: 'X-PLATFORMATIC-USER-IDS' }, id: { lte: 'X-PLATFORMATIC-MAX-ID' } } }
      },
      { role: 'like', entity: 'page', find: true, save: { checks: { title: { like: 'X-PLATFORMATIC-PREFIX' } } } }
    ]
  })
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-ROLE': 'user', 'X-PLATFORMATIC-USER-IDS': [42, 43], 'X-PLATFORMATIC-MAX-ID': 10 })

  for (const [input, allowed] of [
    ['{ id: 1, title: "a", userId: 43 }', true],
    ['{ id: 2, title: "b", userId: 44 }', false],
    ['{ id: 11, title: "c", userId: 42 }', false],
    ['{ title: "d", userId: 42 }', false] // the id check cannot be satisfied without an id
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: bearer(token),
      body: { query: `mutation { insertPages(inputs: [${input}]) { id } }` }
    })
    equal(res.json().errors === undefined, allowed, `${input}: ${res.body}`)
  }

  // `like` cannot be verified on the input, so setting the field is denied
  const likeToken = await app.jwt.sign({ 'X-PLATFORMATIC-ROLE': 'like', 'X-PLATFORMATIC-PREFIX': 'a%' })
  const res = await app.inject({ method: 'POST', url: '/pages', headers: bearer(likeToken), body: { title: 'abc' } })
  equal(res.statusCode, 403)

  deepEqual((await app.platformatic.entities.page.find({})).map(r => r.userId), [43])
})

test('a save creates a row deleted after the check only with the insert permission', async t => {
  // Deletes the row after db-authorization has checked it, before sql-mapper updates it
  async function deleteBeforeUpdate (app) {
    app.platformatic.addEntityHooks('page', {
      async update (original, opts) {
        const { db, sql } = app.platformatic
        await db.query(sql`DELETE FROM pages WHERE id = 1`)
        return original(opts)
      }
    })
  }

  for (const operation of ['save', 'upsert']) {
    for (const [insert, body] of [
      [false, { id: 1, title: 'recreated', userId: 42 }],
      // The insert falls back to the save rule: the checked field is missing
      [undefined, { id: 1, title: 'recreated' }]
    ]) {
      await t.test(`${operation} with insert: ${insert}`, async t => {
        const app = await buildApp(t, { rules: [{ ...ownPagesRule, insert }] }, {
          async plugin (app) {
            await deleteBeforeUpdate(app)
            app.post('/write', (request, reply) => {
              return app.platformatic.entities.page[operation]({ input: request.body, ctx: { app, reply } })
            })
          }
        })
        await seed(app, [{ title: 'mine', userId: 42 }])
        const token = await app.jwt.sign({ 'X-PLATFORMATIC-USER-ID': 42, 'X-PLATFORMATIC-ROLE': 'user' })

        const res = await app.inject({ method: 'POST', url: '/write', headers: bearer(token), body })
        equal(res.statusCode, 403, res.body)
        deepEqual(await app.platformatic.entities.page.find({}), [], 'no row was inserted')
      })
    }
  }
})

test('the input of write operations must be an object without __proto__', async t => {
  async function rawPlugin (app) {
    app.post('/raw/:op', async (request, reply) => {
      const ctx = { app, reply }
      const { page } = app.platformatic.entities
      // JSON.parse keeps __proto__ as an own key, as a body parser allowing it would
      const value = JSON.parse(request.body.value)
      switch (request.params.op) {
        case 'save':
          return page.save({ input: value, fields: ['title'], ctx })
        case 'insert':
          return page.insertMany({ inputs: value, fields: ['title'], ctx })
        default:
          return page.updateMany({ where: { id: { eq: 1 } }, input: value, fields: ['title'], ctx })
      }
    })
  }
  const rule = { ...ownPagesRule, insert: { fields: ['title', 'userId'] }, defaults: { userId: 'X-PLATFORMATIC-USER-ID' } }
  const app = await buildApp(t, { rules: [rule] }, { plugin: rawPlugin })
  await seed(app, [{ title: 'mine', userId: 42 }])
  const token = await app.jwt.sign({ 'X-PLATFORMATIC-USER-ID': 42, 'X-PLATFORMATIC-ROLE': 'user' })

  const attempts = [
    ['save', '0'],
    ['save', '""'],
    ['save', 'false'],
    ['save', 'null'],
    ['save', '{ "title": "a", "__proto__": { "id": 2 } }'],
    ['insert', '[0]'],
    ['insert', '"ab"'],
    ['insert', '[{ "title": "a", "__proto__": { "id": 2 } }]'],
    ['updateMany', '0'],
    ['updateMany', '{ "title": "a", "__proto__": { "userId": 43 } }']
  ]
  const results = []
  for (const [op, value] of attempts) {
    const res = await app.inject({ method: 'POST', url: `/raw/${op}`, headers: bearer(token), body: { value } })
    results.push(`${op} ${value}: ${res.statusCode}`)
  }
  deepEqual(results, attempts.map(([op, value]) => `${op} ${value}: 403`))
  deepEqual(await app.platformatic.entities.page.find({}), [{ id: 1, title: 'mine', userId: 42 }])
})

test('save checks with negative operators reject null', async t => {
  const app = await buildApp(t, {
    rules: [
      { role: 'neq', entity: 'page', find: true, save: { checks: { userId: { neq: 'X-PLATFORMATIC-BLOCKED' } } } },
      { role: 'nin', entity: 'page', find: true, save: { checks: { userId: { nin: 'X-PLATFORMATIC-BLOCKED' } } } }
    ]
  })
  await seed(app, [{ title: 'existing', userId: 42 }])

  for (const [role, blocked] of [['neq', 43], ['nin', [43]]]) {
    const token = await app.jwt.sign({ 'X-PLATFORMATIC-ROLE': role, 'X-PLATFORMATIC-BLOCKED': blocked })
    for (const [method, url] of [['POST', '/pages'], ['PUT', '/pages/1']]) {
      for (const [userId, statusCode] of [[null, 403], [43, 403], [44, 200]]) {
        const res = await app.inject({ method, url, headers: bearer(token), body: { title: 'a', userId } })
        equal(res.statusCode, statusCode, `${role} ${method} ${userId}: ${res.body}`)
      }
    }
  }
})
