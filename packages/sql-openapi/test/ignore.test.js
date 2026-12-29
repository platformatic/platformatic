import sqlMapper from '@platformatic/sql-mapper'
import fastify from 'fastify'
import { ok } from 'node:assert'
import { equal, ok as pass, deepEqual as same } from 'node:assert/strict'
import { test } from 'node:test'
import sqlOpenAPI from '../index.js'
import { clear, connInfo, isSQLite } from './helper.js'

async function createBasicPages (db, sql) {
  if (isSQLite) {
    await db.query(sql`CREATE TABLE pages (
      id INTEGER PRIMARY KEY,
      title VARCHAR(42)
    );`)
    await db.query(sql`CREATE TABLE categories (
      id INTEGER PRIMARY KEY,
      name VARCHAR(42)
    );`)
  } else {
    await db.query(sql`CREATE TABLE pages (
      id SERIAL PRIMARY KEY,
      title VARCHAR(42)
    );`)
    await db.query(sql`CREATE TABLE categories (
      id SERIAL PRIMARY KEY,
      name VARCHAR(42)
    );`)
  }
}

async function createUsersWithPasswordHash (db, sql) {
  if (isSQLite) {
    await db.query(sql`CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      password_hash VARCHAR(255)
    );`)
    await db.query(sql`INSERT INTO users (id, password_hash) VALUES (1, 'hashed-secret');`)
  } else {
    await db.query(sql`CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      password_hash VARCHAR(255)
    );`)
    await db.query(sql`INSERT INTO users (password_hash) VALUES ('hashed-secret');`)
  }
}

test('ignore a table', async t => {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    ignore: {
      categories: true
    },
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(sqlOpenAPI)
  t.after(() => app.close())

  await app.ready()

  {
    const res = await app.inject({
      method: 'GET',
      url: '/documentation/json'
    })
    equal(res.statusCode, 200, 'GET /documentation/json status code')
    const data = res.json()
    equal(data.paths['categories/'], undefined, 'category/ paths are ignored')
  }
})

test('ignore a column', async t => {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    ignore: {
      categories: {
        name: true
      }
    },
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(sqlOpenAPI)
  t.after(() => app.close())

  await app.ready()

  {
    const res = await app.inject({
      method: 'GET',
      url: '/documentation/json'
    })
    equal(res.statusCode, 200, 'GET /documentation/json status code')
    const data = res.json()
    equal(data.components.schemas.Category.properties.name, undefined, 'name property is ignored')
  }
})

test('ignore a table from OpenAPI', async t => {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(sqlOpenAPI, {
    ignore: {
      category: true
    }
  })
  t.after(() => app.close())

  await app.ready()

  {
    const res = await app.inject({
      method: 'GET',
      url: '/documentation/json'
    })
    equal(res.statusCode, 200, 'GET /documentation/json status code')
    const data = res.json()
    equal(data.paths['categories/'], undefined, 'category/ paths are ignored')
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/categories'
    })
    equal(res.statusCode, 404, 'GET /categories status code')
  }

  equal(Boolean(app.platformatic.entities.category), true, 'category entity exists')
})

test('show a warning if there is no ignored entity', async t => {
  const app = fastify({
    loggerInstance: {
      info () {},
      debug () {},
      trace () {},
      fatal () {},
      error () {},
      child () {
        return this
      },
      warn (msg) {
        if (msg === 'Ignored openapi entity "missingEntityPages" not found. Did you mean "page"?') {
          ok('warning message is shown')
        }
      }
    }
  })

  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      pass('onDatabaseLoad called')

      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(sqlOpenAPI, {
    ignore: {
      missingEntityPages: true
    }
  })
  t.after(() => app.close())

  await app.ready()
})

test('show a warning if database is empty', async t => {
  const app = fastify({
    loggerInstance: {
      info () {},
      debug () {},
      trace () {},
      fatal () {},
      error () {},
      child () {
        return this
      },
      warn (msg) {
        if (msg === 'Ignored openapi entity "missingEntityPages" not found.') {
          pass('warning message is shown')
        }
      }
    }
  })

  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      ok('onDatabaseLoad called')

      await clear(db, sql)
    }
  })
  app.register(sqlOpenAPI, {
    ignore: {
      missingEntityPages: true
    }
  })
  t.after(() => app.close())

  await app.ready()
})

test('ignore a column in OpenAPI', async t => {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      pass('onDatabaseLoad called')

      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(sqlOpenAPI, {
    ignore: {
      category: {
        name: true
      }
    }
  })
  t.after(() => app.close())

  await app.ready()

  const res = await app.inject({
    method: 'GET',
    url: '/documentation/json'
  })
  equal(res.statusCode, 200, 'GET /documentation/json status code')
  const data = res.json()
  equal(data.components.schemas.Category.properties.name, undefined, 'name property is ignored')

  const parameters = data.paths['/categories/'].get.parameters
  const hasNameInWhere = parameters.some(parameter => {
    return /.*name.*/.test(parameter.name)
  })
  equal(hasNameInWhere, false)

  const fieldsParameter = parameters.find(parameter => {
    return parameter.name === 'fields' && parameter.in === 'query'
  })

  same(fieldsParameter.schema.items.enum, ['id'])
})

test('ignore a snake_case column in OpenAPI responses using camelCase', async t => {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      pass('onDatabaseLoad called')

      await clear(db, sql)
      await createUsersWithPasswordHash(db, sql)
    }
  })
  app.register(sqlOpenAPI, {
    ignore: {
      user: {
        passwordHash: true
      }
    }
  })
  t.after(() => app.close())

  await app.ready()

  {
    const res = await app.inject({
      method: 'GET',
      url: '/documentation/json'
    })
    equal(res.statusCode, 200, 'GET /documentation/json status code')
    const data = res.json()
    equal(data.components.schemas.User.properties.passwordHash, undefined, 'passwordHash property is ignored')

    const fieldsParameter = data.paths['/users/'].get.parameters.find(parameter => {
      return parameter.name === 'fields' && parameter.in === 'query'
    })

    same(fieldsParameter.schema.items.enum, ['id'])
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/users'
    })
    equal(res.statusCode, 200, 'GET /users status code')

    const data = res.json()
    same(data.map(user => Object.keys(user).sort()), [['id']])
    ok(data[0].id !== undefined)
  }
})

test('show a warning if there is no ignored entity field', async t => {
  const app = fastify({
    loggerInstance: {
      info () {},
      debug () {},
      trace () {},
      fatal () {},
      error () {},
      child () {
        return this
      },
      warn (msg) {
        if (msg === 'Ignored openapi field "missingFieldName" not found in entity "category". Did you mean "name"?') {
          pass('warning message is shown')
        }
      }
    }
  })

  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      pass('onDatabaseLoad called')

      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(sqlOpenAPI, {
    ignore: {
      category: {
        missingFieldName: true
      }
    }
  })
  t.after(() => app.close())

  await app.ready()
})

test('ignored columns cannot be used to filter or sort', async t => {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await db.query(sql`CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        name VARCHAR(42),
        password_hash VARCHAR(255),
        pin VARCHAR(10)
      );`)
      await db.query(sql`CREATE TABLE memberships (
        org_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        secret VARCHAR(42),
        PRIMARY KEY (org_id, user_id)
      );`)
      await db.query(sql`INSERT INTO users (id, name, password_hash, pin) VALUES (1, 'a', 'hashed-secret', '1234')`)
      await db.query(sql`INSERT INTO memberships (org_id, user_id, secret) VALUES (1, 2, 'topsecret')`)
    }
  })
  app.register(sqlOpenAPI, {
    ignore: {
      user: { passwordHash: true, pin: true },
      membership: { secret: true }
    }
  })
  t.after(async () => {
    await clear(app.platformatic.db, app.platformatic.sql)
    await app.close()
  })
  await app.ready()

  const parameters = []
  for (const path of Object.values(app.swagger().paths)) {
    for (const operation of Object.values(path)) {
      parameters.push(...(operation.parameters ?? []).map(p => p.name))
    }
  }
  for (const field of ['passwordHash', 'pin', 'secret']) {
    equal(parameters.some(name => name.startsWith(`where.${field}.`) || name === `orderby.${field}`), false, field)
  }

  // The ignored filters are removed from the query, so they do not change the result
  for (const url of ['/users?where.passwordHash.like=zzz%25', '/users?where.pin.eq=0000', '/users?orderby.passwordHash=asc']) {
    const res = await app.inject({ url })
    equal(res.statusCode, 200, url)
    same(res.json(), [{ id: '1', name: 'a' }], url)
  }
  {
    const res = await app.inject({ url: '/memberships?where.secret.like=zzz%25' })
    equal(res.statusCode, 200)
    same(res.json(), [{ orgId: '1', userId: '2' }])
  }

  for (const url of ['/users?where.or=(passwordHash.like=hashed%25)', '/users?where.or=(name.eq=b|pin.like=12%25)']) {
    for (const request of [{ url }, { method: 'PUT', url, body: { name: 'changed' } }]) {
      const res = await app.inject(request)
      equal(res.statusCode, 400, url)
      equal(res.json().code, 'PLT_SQL_OPENAPI_UNKNOWN_FIELD', url)
    }
  }
  {
    const res = await app.inject({ url: '/users?where.or=(name.eq=a|id.eq=2)' })
    equal(res.statusCode, 200)
    same(res.json(), [{ id: '1', name: 'a' }])
  }
})
