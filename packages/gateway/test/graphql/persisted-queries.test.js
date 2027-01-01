import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { request } from 'undici'
import { createFromConfig, createGraphqlApplication } from '../helper.js'

const query = '{ hello }'
const hash = createHash('sha256').update(query, 'utf8').digest('hex')

async function createGateway (t, graphql) {
  const application = await createGraphqlApplication(t, {
    schema: 'type Query { hello: String }',
    resolvers: { Query: { hello: () => 'world' } }
  })
  const origin = await application.listen()

  const gateway = await createFromConfig(t, {
    server: { logger: { level: 'fatal' } },
    gateway: {
      applications: [{ id: 'graphql1', origin, graphql: true }],
      graphql
    }
  })
  return gateway.start({ listen: true })
}

async function get (url, params) {
  const search = new URLSearchParams(
    Object.entries(params).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)])
  )
  const { statusCode, body } = await request(`${url}/graphql?${search}`)
  return { statusCode, body: await body.json() }
}

async function post (url, payload) {
  const { statusCode, body } = await request(`${url}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  })
  return { statusCode, body: await body.json() }
}

test('an automatic persisted query is answered by its hash once the gateway has seen it', async t => {
  const url = await createGateway(t, { persistedQueryProvider: { type: 'automatic' } })
  const extensions = { persistedQuery: { version: 1, sha256Hash: hash } }

  const unknown = await get(url, { extensions })
  assert.equal(unknown.body.errors[0].message, 'PersistedQueryNotFound')

  const registered = await get(url, { query, extensions })
  assert.deepEqual(registered.body, { data: { hello: 'world' } })

  const persisted = await get(url, { extensions })
  assert.equal(persisted.statusCode, 200)
  assert.deepEqual(persisted.body, { data: { hello: 'world' } })
})

test('a prepared persisted query is answered by its hash', async t => {
  const url = await createGateway(t, { persistedQueries: { [hash]: query } })

  assert.deepEqual((await post(url, { query: hash, persisted: true })).body, { data: { hello: 'world' } })
  assert.deepEqual((await post(url, { query })).body, { data: { hello: 'world' } })
})

test('with onlyPersisted, a query that is not persisted is refused', async t => {
  const url = await createGateway(t, { persistedQueries: { [hash]: query }, onlyPersisted: true })

  assert.deepEqual((await post(url, { query: hash, persisted: true })).body, { data: { hello: 'world' } })
  const refused = await post(url, { query })
  assert.equal(refused.statusCode, 400)
  assert.ok(refused.body.errors)
})

test('a persistedQueryProvider of functions is given to Mercurius as it is', async t => {
  const url = await createGateway(t, {
    persistedQueryProvider: {
      isPersistedQuery: request => request.persisted,
      getHash: request => request.query,
      getQueryFromHash: async id => (id === 'hello' ? query : undefined)
    }
  })

  assert.deepEqual((await post(url, { query: 'hello', persisted: true })).body, { data: { hello: 'world' } })
})
