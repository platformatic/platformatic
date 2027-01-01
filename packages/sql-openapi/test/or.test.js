import Snap from '@matteo.collina/snap'
import sqlMapper from '@platformatic/sql-mapper'
import fastify from 'fastify'
import { equal, ok as pass, deepEqual as same } from 'node:assert/strict'
import { test } from 'node:test'
import sqlOpenAPI from '../index.js'
import { clear, connInfo, isMysql, isSQLite } from './helper.js'

const snap = Snap(import.meta.filename)

test('list', async t => {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      pass('onDatabaseLoad called')

      await clear(db, sql)

      if (isSQLite) {
        await db.query(sql`CREATE TABLE posts (
          id INTEGER PRIMARY KEY,
          title VARCHAR(42),
          long_text TEXT,
          counter INTEGER
        );`)
      } else if (isMysql) {
        await db.query(sql`CREATE TABLE posts (
          id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
          title VARCHAR(42),
          long_text TEXT,
          counter INTEGER
        );`)
      } else {
        await db.query(sql`CREATE TABLE posts (
          id SERIAL PRIMARY KEY,
          title VARCHAR(42),
          long_text TEXT,
          counter INTEGER
        );`)
      }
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
    const openapi = res.json()
    const snapshot = await snap(openapi)
    same(openapi, snapshot)
  }

  const posts = [
    {
      title: 'Dog',
      longText: 'Foo',
      counter: 10
    },
    {
      title: 'Cat',
      longText: 'Bar',
      counter: 20
    },
    {
      title: 'Mouse',
      longText: 'Baz',
      counter: 30
    },
    {
      title: 'Duck',
      longText: 'A duck tale',
      counter: 40
    }
  ]

  for (const body of posts) {
    const res = await app.inject({
      method: 'POST',
      url: '/posts',
      body
    })
    equal(res.statusCode, 200, 'POST /posts status code')
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(title.eq=Dog|title.eq=Cat)&fields=id,title,longText'
    })
    equal(res.statusCode, 200, 'GET /posts?where.or=(title.eq=Dog|title.eq=Cat)&fields=id,title,longText status code')
    same(
      res.json(),
      [
        { id: '1', title: 'Dog', longText: 'Foo' },
        { id: '2', title: 'Cat', longText: 'Bar' }
      ],
      'GET /posts?where.or=(title.eq=Dog|title.eq=Cat)&fields=id,title,longText response'
    )
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(title.eq=Dog|title.eq=Cat)&where.id.eq=1&fields=id,title,longText'
    })
    equal(
      res.statusCode,
      200,
      'GET /posts?where.or=(title.eq=Dog|title.eq=Cat)&where.id.eq=1&fields=id,title,longText status code'
    )
    same(
      res.json(),
      [{ id: '1', title: 'Dog', longText: 'Foo' }],
      'GET /posts?where.or=(title.eq=Dog|title.eq=Cat)&where.id.eq=1&fields=id,title,longText response'
    )
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(counter.eq=10|counter.gte=30)&fields=id,title,longText'
    })
    equal(
      res.statusCode,
      200,
      'GET /posts?where.or=(counter.eq=10|counter.gte=30)&fields=id,title,longText status code'
    )
    same(
      res.json(),
      [
        { id: '1', title: 'Dog', longText: 'Foo' },
        { id: '3', title: 'Mouse', longText: 'Baz' },
        { id: '4', title: 'Duck', longText: 'A duck tale' }
      ],
      'GET /posts?where.or=(counter.eq=10|counter.gte=30)&fields=id,title,longText response'
    )
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(title.eq=Dog|title.eq=Duck)&fields=id,title,longText'
    })
    equal(res.statusCode, 200, 'GET /posts?where.or=(title.eq=Dog|title.eq=Duck)&fields=id,title,longText status code')
    same(
      res.json(),
      [
        { id: '1', title: 'Dog', longText: 'Foo' },
        { id: '4', title: 'Duck', longText: 'A duck tale' }
      ],
      'GET /posts?where.or=(title.eq=Dog|title.eq=Duck)&fields=id,title,longText response'
    )
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(title.eq=Dog|longText.eq=Baz)&fields=id,title,longText'
    })
    equal(
      res.statusCode,
      200,
      'GET /posts?where.or=(title.eq=Dog|longText.eq=Baz)&fields=id,title,longText status code'
    )
    same(
      res.json(),
      [
        { id: '1', title: 'Dog', longText: 'Foo' },
        { id: '3', title: 'Mouse', longText: 'Baz' }
      ],
      'GET /posts?where.or=(title.eq=Dog|longText.eq=Baz)&fields=id,title,longText response'
    )
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(title.eq=Dog|longText.eq=Baz)&where.counter.in=10,20&fields=id,title,longText'
    })
    equal(
      res.statusCode,
      200,
      'GET /posts?where.or=(title.eq=Dog|longText.eq=Baz)&where.counter.in=10,20&fields=id,title,longText status code'
    )
    same(
      res.json(),
      [{ id: '1', title: 'Dog', longText: 'Foo' }],
      'GET /posts?where.or=(title.eq=Dog|longText.eq=Baz)&where.counter.in=10,20&fields=id,title,longText response'
    )
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(counter.in=10,20|counter.in=20,30)&fields=id,title,longText'
    })
    equal(
      res.statusCode,
      200,
      'GET /posts?where.or=(counter.in=10,20|counter.in=20,30)&fields=id,title,longText status code'
    )
    same(
      res.json(),
      [
        { id: '1', title: 'Dog', longText: 'Foo' },
        { id: '2', title: 'Cat', longText: 'Bar' },
        { id: '3', title: 'Mouse', longText: 'Baz' }
      ],
      'GET /posts?where.or=(counter.in=10,20|counter.in=20,30)&fields=id,title,longText response'
    )
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(longText.in=Foo,Bar|longText.in=Bar,Baz)&fields=id,title,longText'
    })
    equal(
      res.statusCode,
      200,
      'GET /posts?where.or=(longText.in=Foo,Bar|longText.in=Bar,Baz)&fields=id,title,longText status code'
    )
    same(
      res.json(),
      [
        { id: '1', title: 'Dog', longText: 'Foo' },
        { id: '2', title: 'Cat', longText: 'Bar' },
        { id: '3', title: 'Mouse', longText: 'Baz' }
      ],
      'GET /posts?where.or=(longText.in=Foo,Bar|longText.in=Bar,Baz)&fields=id,title,longText response'
    )
  }

  // Invalid field name in where.or should return 400, not 500
  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(NONEXISTENT.eq=test)'
    })
    equal(res.statusCode, 400, 'GET /posts?where.or with invalid field returns 400')
  }

  // Invalid field name with in modifier should return 400, not 500
  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.or=(INVALID.in=a,b,c)'
    })
    equal(res.statusCode, 400, 'GET /posts?where.or with invalid field and in modifier returns 400')
  }
})

async function buildNotesApp (t, opts = {}) {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)

      if (isSQLite) {
        await db.query(sql`CREATE TABLE posts (
          id INTEGER PRIMARY KEY,
          title VARCHAR(42),
          note VARCHAR(42)
        );`)
      } else if (isMysql) {
        await db.query(sql`CREATE TABLE posts (
          id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
          title VARCHAR(42),
          note VARCHAR(42)
        );`)
      } else {
        await db.query(sql`CREATE TABLE posts (
          id SERIAL PRIMARY KEY,
          title VARCHAR(42),
          note VARCHAR(42)
        );`)
      }
    },
    hooks: opts.hooks
  })
  if (opts.beforeOpenAPI) {
    app.register(async app => opts.beforeOpenAPI(app))
  }
  app.register(sqlOpenAPI)
  t.after(() => app.close())
  await app.ready()
  return app
}

async function insertPosts (app, posts) {
  for (const body of posts) {
    const res = await app.inject({ method: 'POST', url: '/posts', body })
    equal(res.statusCode, 200, 'POST /posts status code')
  }
}

const byId = (a, b) => Number(a.id) - Number(b.id)

test('where.or keeps a value that contains =', async t => {
  const app = await buildNotesApp(t)
  await insertPosts(app, [{ title: 'a' }, { title: 'a=b' }, { title: 'c' }, { title: 'd' }])
  const or = encodeURIComponent('(title.eq=a=b|title.eq=c)')

  {
    const res = await app.inject({
      method: 'GET',
      url: `/posts?where.or=${or}&fields=id,title&orderby.id=asc`
    })
    equal(res.statusCode, 200)
    same(res.json(), [
      { id: '2', title: 'a=b' },
      { id: '3', title: 'c' }
    ])
  }

  {
    const res = await app.inject({
      method: 'PUT',
      url: `/posts?where.or=${or}&fields=id,title,note`,
      body: { note: 'updated' }
    })
    equal(res.statusCode, 200)
    same(res.json().sort(byId), [
      { id: '2', title: 'a=b', note: 'updated' },
      { id: '3', title: 'c', note: 'updated' }
    ])
  }

  {
    const res = await app.inject({
      method: 'GET',
      url: '/posts?where.note.eq=updated&fields=id,title&orderby.id=asc'
    })
    same(res.json(), [
      { id: '2', title: 'a=b' },
      { id: '3', title: 'c' }
    ])
  }
})

test('where.or supports isNull like where', async t => {
  const app = await buildNotesApp(t)
  await insertPosts(app, [
    { title: 'Dog', note: 'woof' },
    { title: 'Cat' },
    { title: 'Mouse', note: 'squeak' },
    { title: 'Duck' }
  ])

  const get = async url => {
    const res = await app.inject({ method: 'GET', url: url + '&fields=id,title&orderby.id=asc' })
    equal(res.statusCode, 200, url)
    return res.json()
  }

  for (const value of ['true', 'false']) {
    same(await get(`/posts?where.or=(note.isNull=${value})`), await get(`/posts?where.note.isNull=${value}`))
  }

  same(await get('/posts?where.or=(note.isNull=true)'), [
    { id: '2', title: 'Cat' },
    { id: '4', title: 'Duck' }
  ])

  same(await get('/posts?where.or=(note.isNull=true|title.eq=Dog)'), [
    { id: '1', title: 'Dog' },
    { id: '2', title: 'Cat' },
    { id: '4', title: 'Duck' }
  ])

  same(await get('/posts?where.or=(note.isNull=false|title.eq=Cat)&where.title.neq=Mouse'), [
    { id: '1', title: 'Dog' },
    { id: '2', title: 'Cat' }
  ])

  {
    const res = await app.inject({
      method: 'PUT',
      url: '/posts?where.or=(note.isNull=true|title.eq=Dog)&fields=id,title,note',
      body: { note: 'set' }
    })
    equal(res.statusCode, 200)
    same(res.json().sort(byId), [
      { id: '1', title: 'Dog', note: 'set' },
      { id: '2', title: 'Cat', note: 'set' },
      { id: '4', title: 'Duck', note: 'set' }
    ])
  }

  for (const value of ['yes', '', 'TRUE', '1']) {
    for (const method of ['GET', 'PUT']) {
      const res = await app.inject({
        method,
        url: '/posts?where.or=' + encodeURIComponent(`(note.isNull=${value})`),
        body: method === 'PUT' ? { note: 'x' } : undefined
      })
      equal(res.statusCode, 400, `${method} isNull=${value}`)
    }
  }
})

test('where.or splits list operators of array fields like where', async t => {
  // Array columns exist only in PostgreSQL: mark a text column as an array and
  // record the where the mapper receives, so the test runs on every database
  const seen = []
  const app = await buildNotesApp(t, {
    beforeOpenAPI (app) {
      app.platformatic.entities.post.fields.note.isArray = true
    },
    hooks: {
      Post: {
        async find (original, { where }) {
          seen.push(where)
          return []
        }
      }
    }
  })

  for (const modifier of ['contains', 'contained', 'overlaps']) {
    seen.length = 0
    let res = await app.inject({ method: 'GET', url: `/posts?where.note.${modifier}=a,b` })
    equal(res.statusCode, 200)
    res = await app.inject({ method: 'GET', url: `/posts?where.or=(note.${modifier}=a,b)` })
    equal(res.statusCode, 200)
    same(seen, [{ note: { [modifier]: ['a', 'b'] } }, { or: [{ note: { [modifier]: ['a', 'b'] } }] }])
  }
})
