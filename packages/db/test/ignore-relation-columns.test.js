import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { request } from 'undici'
import { updateSchemaLock } from '../lib/utils.js'
import { createFromConfig, getConnectionInfo } from './helper.js'

// The option reaches @platformatic/sql-mapper through the db configuration;
// this file pins that wiring and the validation of the configuration.
async function createApp (t, db) {
  const { connectionInfo, dropTestDB } = await getConnectionInfo('sqlite')

  let app
  try {
    app = await createFromConfig(t, {
      server: {
        hostname: '127.0.0.1',
        port: 0,
        logger: { level: 'fatal' }
      },
      db: {
        ...connectionInfo,
        async onDatabaseLoad (db, sql) {
          await db.query(sql`CREATE TABLE authors (
            id INTEGER PRIMARY KEY,
            org_id INTEGER NOT NULL,
            UNIQUE (id, org_id)
          );`)
          await db.query(sql`CREATE TABLE posts (
            id INTEGER PRIMARY KEY,
            org_id INTEGER NOT NULL,
            author_id INTEGER NOT NULL,
            FOREIGN KEY (author_id, org_id) REFERENCES authors (id, org_id)
          );`)
        },
        ...db
      }
    })
    await app.start({ listen: true })
  } catch (err) {
    // The application is stopped before its database file is removed.
    await app?.stop()
    await dropTestDB()
    throw err
  }
  t.after(async () => {
    await app.stop()
    await dropTestDB()
  })

  return app
}

async function navigationPaths (app) {
  const res = await request(`${app.url}/documentation/json`)
  assert.equal(res.statusCode, 200)
  const spec = await res.body.json()
  return Object.keys(spec.paths)
    .filter(path => /\{id\}\/.+/.test(path))
    .sort()
}

test('db.ignoreRelationColumns defaults to no ignored column', async t => {
  const app = await createApp(t, {})

  assert.deepEqual(await navigationPaths(app), [
    '/authors/{id}/postAuthorId',
    '/authors/{id}/postOrgId',
    '/posts/{id}/author',
    '/posts/{id}/org'
  ])
})

test('db.openapi.countIgnoredRelations reaches the routes', async t => {
  const app = await createApp(t, {
    ignoreRelationColumns: [{ column: 'org_id' }],
    openapi: { countIgnoredRelations: false }
  })

  assert.deepEqual(await navigationPaths(app), ['/authors/{id}/posts', '/posts/{id}/author'])
})

test('db.ignoreRelationColumns reaches the mapper', async t => {
  const app = await createApp(t, { ignoreRelationColumns: [{ column: 'org_id' }] })

  assert.deepEqual(await navigationPaths(app), ['/authors/{id}/postAuthorId', '/posts/{id}/author'])
})

test('db.ignoreRelationColumns rejects an entry without a column', async t => {
  await assert.rejects(createApp(t, { ignoreRelationColumns: [{ table: 'posts' }] }), err => {
    // Refused by the configuration schema, before the mapper reads it.
    assert.doesNotMatch(String(err.code), /^PLT_SQL_MAPPER/)
    assert.match(err.message, /ignoreRelationColumns/)
    assert.match(err.message, /column/)
    return true
  })
})

test('db.ignoreRelationColumns rejects an entry with an unknown key', async t => {
  await assert.rejects(createApp(t, { ignoreRelationColumns: [{ column: 'org_id', tabel: 'posts' }] }), err => {
    assert.doesNotMatch(String(err.code), /^PLT_SQL_MAPPER/)
    assert.match(err.message, /ignoreRelationColumns/)
    assert.match(err.message, /additional properties/)
    return true
  })
})

test('db.ignoreRelationColumns stops the start on an entry that matches nothing', async t => {
  await assert.rejects(createApp(t, { ignoreRelationColumns: [{ column: 'missing_id' }] }), err => {
    assert.equal(err.code, 'PLT_SQL_MAPPER_IGNORED_RELATION_COLUMN_NOT_FOUND')
    return true
  })
})

test('the schema lock is written without reading db.ignoreRelationColumns', async t => {
  // The lock is refreshed after a migration, which may have removed the foreign
  // key an entry names: the entries are checked when the application starts.
  // The same connection generates the types and seeds.
  const { connectionInfo, dropTestDB } = await getConnectionInfo('sqlite')
  t.after(() => dropTestDB())
  const directory = await mkdtemp(join(tmpdir(), 'ignore-relation-columns-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'schema.lock')
  const logger = { trace () {}, debug () {}, info () {}, warn () {}, error () {} }

  await updateSchemaLock(logger, {
    db: {
      ...connectionInfo,
      schemalock: { path },
      ignoreRelationColumns: [{ column: 'missing_id' }],
      async onDatabaseLoad (db, sql) {
        await db.query(sql`CREATE TABLE authors (
          id INTEGER PRIMARY KEY
        );`)
      }
    }
  })

  const dbschema = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(
    dbschema.map(table => table.table),
    ['authors']
  )
})
