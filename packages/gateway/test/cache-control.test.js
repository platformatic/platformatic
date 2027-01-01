import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeCacheControl } from '../lib/cache-control.js'

test('mergeCacheControl keeps the smallest times', () => {
  assert.equal(
    mergeCacheControl(['public, max-age=60, s-maxage=600', 'public, max-age=300, stale-while-revalidate=30']),
    'public, max-age=60, s-maxage=300'
  )
  assert.equal(
    mergeCacheControl(['max-age=60, stale-while-revalidate=30', 'max-age=60, stale-while-revalidate=10, stale-if-error=5']),
    'max-age=60, stale-while-revalidate=10'
  )
})

test('mergeCacheControl is private when one part is, and public only when each is', () => {
  assert.equal(mergeCacheControl(['public, max-age=60', 'private, max-age=30']), 'private, max-age=30')
  assert.equal(mergeCacheControl(['public, max-age=60', 'max-age=60']), 'max-age=60')
  assert.equal(mergeCacheControl(['public, max-age=60']), 'public, max-age=60')
})

test('mergeCacheControl gives none for a part without a cache-control or a max-age', () => {
  assert.equal(mergeCacheControl([]), undefined)
  assert.equal(mergeCacheControl(['public, max-age=60', undefined]), undefined)
  assert.equal(mergeCacheControl(['public, max-age=60', 'public']), undefined)
  assert.equal(mergeCacheControl(['public, max-age=sixty']), undefined)
  assert.equal(mergeCacheControl(['max-age=60, s-maxage=sixty']), 'max-age=60')
})

test('mergeCacheControl gives no-store or no-cache when one part does', () => {
  assert.equal(mergeCacheControl(['public, max-age=60', 'no-store']), 'no-store')
  assert.equal(mergeCacheControl(['public, max-age=60', 'no-cache']), 'no-cache')
})

test('mergeCacheControl keeps the revalidation of any part, and immutable of all', () => {
  assert.equal(
    mergeCacheControl(['public, max-age=60, must-revalidate, immutable', 'public, max-age=60, proxy-revalidate']),
    'public, max-age=60, must-revalidate, proxy-revalidate'
  )
  assert.equal(mergeCacheControl(['Public, Max-Age=60, Immutable']), 'public, max-age=60, immutable')
})
