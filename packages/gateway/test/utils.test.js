import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isFetchable, prefixWithSlash, withoutHopByHopHeaders } from '../lib/utils.js'

test('should add slash if needed', async t => {
  const expectations = [
    { input: '', output: '/' },
    { input: '/foobar', output: '/foobar' },
    { input: undefined, output: '' },
    { input: null, output: '' }
  ]

  for (const exp of expectations) {
    assert.equal(prefixWithSlash(exp.input), exp.output)
  }
})

test('isFetchable unit test', t => {
  const cases = [
    { label: 'empty application', params: {}, expected: false },
    { label: 'openapi application from file', params: { openapi: { file: '/to/file' } }, expected: false },
    {
      label: 'openapi+graphql application, openapi has url',
      params: { openapi: { url: 'http://application/opeanapi' }, graphql: true },
      expected: true
    },
    { label: 'openapi+graphql application with default', params: { graphql: true, openapi: true }, expected: true },
    { label: 'graphql application', params: { graphql: { graphqlEndpoint: '/graphql' } }, expected: true },
    { label: 'graphql application from file', params: { graphql: { file: '/to/schema.graphql' } }, expected: false },
    {
      label: 'openapi+graphql application, openapi has url, graphql from file',
      params: { openapi: { url: 'http://application/opeanapi' }, graphql: { file: '/to/schema.graphql' } },
      expected: true
    }
  ]

  for (const c of cases) {
    assert.equal(isFetchable(c.params), c.expected, c.label)
  }
})

test('withoutHopByHopHeaders removes the headers of the connection', t => {
  const headers = {
    'content-type': 'text/html',
    'set-cookie': ['a=1', 'b=2'],
    connection: 'keep-alive, X-Hop ,, x-other',
    'keep-alive': 'timeout=5',
    'proxy-connection': 'keep-alive',
    te: 'trailers',
    'transfer-encoding': 'chunked',
    upgrade: 'h2c',
    'x-hop': 'yes',
    'X-Other': 'yes',
    'x-kept': 'yes'
  }
  const original = structuredClone(headers)

  assert.deepEqual(withoutHopByHopHeaders(headers), {
    'content-type': 'text/html',
    'set-cookie': ['a=1', 'b=2'],
    'x-kept': 'yes'
  })
  assert.deepEqual(headers, original)
})

test('withoutHopByHopHeaders supports repeated and mixed-case Connection headers', t => {
  assert.deepEqual(
    withoutHopByHopHeaders({ Connection: ['close', 'x-first'], 'Transfer-Encoding': 'chunked', 'x-first': '1', etag: '"1"' }),
    { etag: '"1"' }
  )
  assert.deepEqual(withoutHopByHopHeaders({ 'content-length': '2' }), { 'content-length': '2' })
  assert.deepEqual(withoutHopByHopHeaders({}), {})
})
