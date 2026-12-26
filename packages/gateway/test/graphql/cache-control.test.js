import assert from 'node:assert/strict'
import { test } from 'node:test'
import { request } from 'undici'
import { createFromConfig, createGraphqlApplication } from '../helper.js'

async function createGateway (t, cacheControl) {
  const books = await createGraphqlApplication(t, {
    schema: 'type Query { book: String }',
    resolvers: {
      Query: {
        book: (_, args, context) => {
          context.reply.header('cache-control', 'public, max-age=60')
          return 'Dune'
        }
      }
    }
  })
  const authors = await createGraphqlApplication(t, {
    schema: 'type Query { author: String, failing: String }',
    resolvers: {
      Query: {
        author: (_, args, context) => {
          context.reply.header('cache-control', 'public, max-age=300, s-maxage=30')
          return 'Frank Herbert'
        },
        failing: () => {
          throw new Error('failing')
        }
      }
    }
  })
  const readers = await createGraphqlApplication(t, {
    schema: 'type Query { reader: String }',
    resolvers: { Query: { reader: () => 'Alice' } }
  })

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [
        { id: 'books', origin: await books.listen(), graphql: true },
        { id: 'authors', origin: await authors.listen(), graphql: true },
        { id: 'readers', origin: await readers.listen(), graphql: true }
      ],
      graphql: { cacheControl }
    }
  })
  return gateway.start({ listen: true })
}

async function get (url, query) {
  const { headers, body } = await request(`${url}/graphql?${new URLSearchParams({ query })}`)
  return { cacheControl: headers['cache-control'], body: await body.json() }
}

test('a GET gets the cache-control of the answers of the applications', async t => {
  const url = await createGateway(t, true)

  const answer = await get(url, '{ book author }')
  assert.deepEqual(answer.body, { data: { book: 'Dune', author: 'Frank Herbert' } })
  assert.equal(answer.cacheControl, 'public, max-age=60, s-maxage=30')

  assert.equal((await get(url, '{ book }')).cacheControl, 'public, max-age=60')
})

test('a GET gets no cache-control when an application gives none', async t => {
  const url = await createGateway(t, true)

  const answer = await get(url, '{ book reader }')
  assert.deepEqual(answer.body, { data: { book: 'Dune', reader: 'Alice' } })
  assert.equal(answer.cacheControl, undefined)
})

test('a GET with errors gets no cache-control', async t => {
  const url = await createGateway(t, true)

  const answer = await get(url, '{ book failing }')
  assert.ok(answer.body.errors)
  assert.equal(answer.cacheControl, undefined)
})

test('a POST gets no cache-control', async t => {
  const url = await createGateway(t, true)

  const { headers, body } = await request(`${url}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ book }' })
  })
  assert.deepEqual(await body.json(), { data: { book: 'Dune' } })
  assert.equal(headers['cache-control'], undefined)
})

test('without cacheControl, a GET gets no cache-control', async t => {
  const url = await createGateway(t, false)

  const answer = await get(url, '{ book }')
  assert.deepEqual(answer.body, { data: { book: 'Dune' } })
  assert.equal(answer.cacheControl, undefined)
})
