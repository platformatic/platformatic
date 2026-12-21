import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { applyMigrations } from '../../lib/commands/migrations-apply.js'
import { connectDB } from './helper.js'
import { createCapturingLogger, createTestContext, withEnvironmentVariables } from './test-utilities.js'

test('migrations:apply coerces a numeric field set from an env placeholder', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plt-db-env-coercion-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const dbFile = join(dir, 'db.sqlite')
  const migrationsDir = join(dir, 'migrations')
  await mkdir(migrationsDir)
  await writeFile(join(migrationsDir, '001.do.sql'), 'CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT);')
  await writeFile(join(migrationsDir, '001.undo.sql'), 'DROP TABLE pages;')

  const configPath = join(dir, 'platformatic.json')
  await writeFile(
    configPath,
    JSON.stringify({
      db: {
        connectionString: `sqlite://${dbFile}`,
        poolSize: '{PG_POOL_SIZE}'
      },
      migrations: {
        dir: 'migrations'
      }
    })
  )

  const logger = createCapturingLogger()
  const context = createTestContext()

  await withEnvironmentVariables({ PG_POOL_SIZE: '20' }, async () => {
    await applyMigrations(logger, configPath, [], context)
  })()

  const db = await connectDB({ connectionString: `sqlite://${dbFile}` })
  const tables = await db.query(db.sql("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pages'"))
  await db.dispose()
  assert.equal(tables.length, 1)
})
