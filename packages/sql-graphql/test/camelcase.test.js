import sqlEvents from '@platformatic/sql-events'
import sqlMapper from '@platformatic/sql-mapper'
import { on } from 'node:events'
import Fastify from 'fastify'
import { equal, deepEqual as same } from 'node:assert/strict'
import { test } from 'node:test'
import { PassThrough } from 'stream'
import WebSocket, { createWebSocketStream } from 'ws'
import sqlGraphQL from '../index.js'
import { clear, connInfo, isSQLite } from './helper.js'

async function createBasicPages (db, sql) {
  if (isSQLite) {
    await db.query(sql`CREATE TABLE pages (
      page_id INTEGER PRIMARY KEY,
      title VARCHAR(42)
    );`)
  } else {
    await db.query(sql`CREATE TABLE pages (
      page_id SERIAL PRIMARY KEY,
      title VARCHAR(42)
    );`)
  }
}

function createWebSocketClient (t, app) {
  const ws = new WebSocket('ws://localhost:' + app.server.address().port + '/graphql', 'graphql-ws')
  const client = createWebSocketStream(ws, { encoding: 'utf8', objectMode: true })
  t.after(() => {
    client.destroy()
  })
  client.setEncoding('utf8')
  // Buffer messages while HTTP mutations are awaited, including same-tick replies.
  const messages = on(client, 'data')
  t.after(() => messages.return())
  return { client, ws, messages }
}

test('subscription - crud when there is a primary key to be camelised', async t => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)
    }
  })
  app.register(sqlEvents)
  app.register(sqlGraphQL)

  await app.listen({ port: 0 })

  const { client, messages } = createWebSocketClient(t, app)

  client.write(
    JSON.stringify({
      type: 'connection_init'
    })
  )

  {
    const query = `subscription {
      pageSaved {
        pageId
        title
      }
    }`
    client.write(
      JSON.stringify({
        id: 1,
        type: 'start',
        payload: {
          query
        }
      })
    )
  }

  {
    const query = `subscription {
      pageDeleted {
        pageId
      }
    }`
    client.write(
      JSON.stringify({
        id: 2,
        type: 'start',
        payload: {
          query
        }
      })
    )
  }

  {
    const [chunk] = (await messages.next()).value
    const data = JSON.parse(chunk)
    equal(data.type, 'connection_ack')
  }

  await app.inject({
    method: 'POST',
    url: '/graphql',
    body: {
      query: `
        mutation {
          savePage(input: { title: "Hello World" }) {
            pageId
          }
        }
      `
    }
  })

  {
    const [chunk] = (await messages.next()).value
    const data = JSON.parse(chunk)
    same(data, {
      id: 1,
      type: 'data',
      payload: {
        data: {
          pageSaved: {
            pageId: '1',
            title: 'Hello World'
          }
        }
      }
    })
  }

  await app.inject({
    method: 'POST',
    url: '/graphql',
    body: {
      query: `
        mutation {
          savePage(input: { pageId: 1, title: "Il libraccio" }) {
            pageId
          }
        }
      `
    }
  })

  {
    const [chunk] = (await messages.next()).value
    const data = JSON.parse(chunk)
    same(data, {
      id: 1,
      type: 'data',
      payload: {
        data: {
          pageSaved: {
            pageId: '1',
            title: 'Il libraccio'
          }
        }
      }
    })
  }

  await app.inject({
    method: 'POST',
    url: '/graphql',
    body: {
      query: `
        mutation {
          deletePages(where: { pageId: { eq: 1 } }) {
            pageId
          }
        }
      `
    }
  })

  {
    const [chunk] = (await messages.next()).value
    const data = JSON.parse(chunk)
    same(data, {
      id: 2,
      type: 'data',
      payload: {
        data: {
          pageDeleted: {
            pageId: '1'
          }
        }
      }
    })
  }

  {
    const [received, stored] = await Promise.all([
      (async function () {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          body: {
            query: `
            mutation batch($inputs : [PageInput]!) {
              insertPages (inputs: $inputs) {
                pageId
                title
              }
            }
          `,
            variables: {
              inputs: [{ title: 'Page 1' }, { title: 'Page 2' }, { title: 'Page 3' }]
            }
          }
        })
        const pages = res.json().data.insertPages
        return pages
      })(),
      (async function () {
        const pages = []
        const second = new PassThrough({ objectMode: true })
        client.pipe(second)
        for await (const chunk of second) {
          const data = JSON.parse(chunk)
          pages.push(data.payload.data.pageSaved)
          if (pages.length === 3) {
            break
          }
        }
        return pages
      })()
    ])

    same(received, stored)
  }
})

test('subscription - crud with a primary key to be camelised, two schemas and a ignore', async t => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createBasicPages(db, sql)

      if (isSQLite) {
        await db.query(sql`CREATE TABLE categories (
          category_id INTEGER PRIMARY KEY,
          name VARCHAR(42)
        );`)
      } else {
        await db.query(sql`CREATE TABLE categories (
          category_id SERIAL PRIMARY KEY,
          name VARCHAR(42)
        );`)
      }
    }
  })
  app.register(sqlEvents)
  app.register(sqlGraphQL, {
    subscriptionIgnore: ['category']
  })

  await app.listen({ port: 0 })

  const { client, messages } = createWebSocketClient(t, app)
  t.after(() => client.destroy())

  client.write(
    JSON.stringify({
      type: 'connection_init'
    })
  )

  {
    const [chunk] = (await messages.next()).value
    const data = JSON.parse(chunk)
    equal(data.type, 'connection_ack')
  }

  {
    const query = `subscription {
      categorySaved {
        categoryId
      }
    }`
    client.write(
      JSON.stringify({
        categoryId: 1,
        type: 'start',
        payload: {
          query
        }
      })
    )
  }

  {
    const [chunk] = (await messages.next()).value
    const data = JSON.parse(chunk)
    same(data.payload, [
      {
        locations: [{ line: 2, column: 7 }],
        message: 'The subscription field "categorySaved" is not defined.'
      }
    ])
  }
})
