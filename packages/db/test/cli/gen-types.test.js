import { createDirectory, safeRemove } from '@platformatic/foundation'
import { execa } from 'execa'
import assert from 'node:assert/strict'
import fsPromises, { cp, readFile, symlink } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import pino from 'pino'
import split from 'split2'
import tstyche from 'tstyche/tag'
import { create } from '../../index.js'
import { applyMigrations } from '../../lib/commands/migrations-apply.js'
import { generateTypes } from '../../lib/commands/types.js'
import { safeKill, startPath } from './helper.js'
import { createCapturingLogger, createTestContext, withWorkingDirectory } from './test-utilities.js'

let counter = 0

async function prepareTemporaryDirectory (t, testDir) {
  const cwd = resolve(import.meta.dirname, '..', 'tmp', `gen-types-clone-${counter++}`)

  t.after(async () => {
    await safeRemove(cwd)
  })

  await safeRemove(cwd)
  await createDirectory(cwd)
  await cp(testDir, cwd, { recursive: true })
  await linkDependencies(cwd)

  return cwd
}

async function linkDependencies (root) {
  await createDirectory(resolve(root, 'node_modules/@platformatic'))
  await symlink(resolve(import.meta.dirname, '../../'), resolve(root, 'node_modules/@platformatic/db'), 'dir')
}

test('generate ts types', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)

  const logger = createCapturingLogger()
  const context = createTestContext()
  const configFile = resolve(cwd, 'platformatic.db.json')

  await withWorkingDirectory(cwd, async () => {
    await applyMigrations(logger, configFile, [], context)
    await generateTypes(logger, configFile, [], context)
  })()

  await tstyche`--quiet --root ${cwd}`
})

test('generate ts types without changing the cwd', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)

  const logger = createCapturingLogger()
  const context = createTestContext()
  const configFile = resolve(cwd, 'platformatic.db.json')

  await applyMigrations(logger, configFile, [], context)
  await generateTypes(logger, configFile, [], context)

  await tstyche`--quiet --root ${cwd}`
})

test('generate ts types twice', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const logger = createCapturingLogger()
  const context = createTestContext()

  await withWorkingDirectory(cwd, async () => {
    await applyMigrations(logger, configFile, [], context)
    await generateTypes(logger, configFile, [], context)
    await generateTypes(logger, configFile, [], context)
  })()

  await tstyche`--quiet --root ${cwd}`
})

test('should show warning if there is no entities', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'auto-gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const logger = createCapturingLogger()
  const context = createTestContext()

  await withWorkingDirectory(cwd, async () => {
    await generateTypes(logger, configFile, [], context)
  })()

  const output = logger.getCaptured()
  assert.ok(output.includes('No entities found in your schema. Types were NOT generated.'))
  assert.ok(output.includes('Make sure you have applied all the migrations and try again.'))
})

test('run migrate command with type generation', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'auto-gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const fieldRegex = /\n\s*(\w+)\??:/g

  const logger = createCapturingLogger()
  const context = createTestContext()

  await withWorkingDirectory(cwd, async () => {
    await applyMigrations(logger, configFile, [], context)
  })()

  const output = logger.getCaptured()
  assert.equal(output.includes('Generated type for Movie entity.'), true)

  const indexDTs = await readFile(resolve(cwd, 'types', 'index.d.ts'), 'utf8')
  assert.equal(indexDTs.indexOf('AggregateRating') < indexDTs.indexOf('Movie'), true)
  const aggregateRatingDTs = await readFile(resolve(cwd, 'types', 'aggregateRating.d.ts'), 'utf8')
  assert.deepEqual(
    [...aggregateRatingDTs.matchAll(fieldRegex)].map(m => m[1]),
    ['id', 'movieId', 'rating', 'ratingType']
  )
  const movieDTs = await readFile(resolve(cwd, 'types', 'movie.d.ts'), 'utf8')
  assert.deepEqual(
    [...movieDTs.matchAll(fieldRegex)].map(m => m[1]),
    ['id', 'boxOffice', 'title', 'year']
  )

  await tstyche`--quiet --root ${cwd}`
})

test('run migrate command with type generation without plugin in config', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'auto-gen-types-no-plugin')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const logger = createCapturingLogger()
  const context = createTestContext()

  await withWorkingDirectory(cwd, async () => {
    await applyMigrations(logger, configFile, [], context)
  })()

  const output = logger.getCaptured()
  assert.equal(output.includes('Generated type for Graph entity.'), true)

  await tstyche`--quiet --root ${cwd}`
})

test('production startup skips automatic type generation', async t => {
  const cwd = await prepareTemporaryDirectory(t, resolve(import.meta.dirname, '../fixtures/auto-gen-types-no-plugin'))
  const app = await create(resolve(cwd, 'platformatic.db.json'), undefined, { isProduction: true })
  t.after(() => app.stop())

  await app.start({ listen: false })
  assert.equal((await app.getConfig()).types.autogenerate, false)
  await assert.rejects(readFile(resolve(cwd, 'types/index.d.ts')), { code: 'ENOENT' })
})

for (const code of ['EROFS', 'EACCES']) {
  test(`automatic type generation handles ${code} on startup`, async t => {
    const cwd = await prepareTemporaryDirectory(t, resolve(import.meta.dirname, '../fixtures/auto-gen-types-no-plugin'))
    const configFile = resolve(cwd, 'platformatic.db.json')
    const warnings = []
    const logger = pino({ level: 'warn' }, { write: line => warnings.push(JSON.parse(line)) })
    const app = await create(configFile, undefined, { logger })
    t.after(() => app.stop())

    // Fail only the types directory creation so migrations and the database remain writable.
    const mkdir = fsPromises.mkdir
    const types = resolve(cwd, 'types')
    t.mock.method(fsPromises, 'mkdir', async (path, ...args) => {
      if (path === types) {
        throw Object.assign(new Error(code), { code, path })
      }
      return mkdir(path, ...args)
    })
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })

    if (code === 'EACCES') {
      await assert.rejects(app.start({ listen: false }), { code })
      return
    }

    await app.start({ listen: false })
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].level, 40)
    assert.equal(warnings[0].err.code, 'EROFS')
    assert.match(warnings[0].msg, /read-only/)
    await assert.rejects(generateTypes(logger, configFile, []), { code })
  })
}

test('generate types on start', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'auto-gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)

  const child = execa('node', [startPath], { cwd })
  t.after(async () => {
    await safeKill(child)
  })

  const splitter = split()
  child.stdout.pipe(splitter)

  let found = false
  for await (const data of splitter) {
    if (data.match(/(.*)Generated type for(.*)/)) {
      found = true
      break
    }
  }
  assert.equal(found, true)

  await setTimeout(100)

  await tstyche`--quiet --root ${cwd}`
})

test('generate types on start in a different cwd', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'auto-gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const child = execa('node', [startPath, configFile], { cwd })
  t.after(async () => {
    await safeKill(child)
  })

  const splitter = split()
  child.stdout.pipe(splitter)

  let found = false
  for await (const data of splitter) {
    // Check if the output contains the expected message about generated types
    if (data.match(/(.*)Generated type for(.*)/)) {
      found = true
      break
    }
  }
  assert.equal(found, true)

  await setTimeout(100)

  await tstyche`--quiet --root ${cwd}`
})

test('correctly format entity type names', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'chars-gen-types')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const logger = createCapturingLogger()
  const context = createTestContext()

  await withWorkingDirectory(cwd, async () => {
    await applyMigrations(logger, configFile, [], context)
  })()

  const output = logger.getCaptured()
  assert.equal(output.includes('Generated type for PltDb entity.'), true)

  await tstyche`--quiet --root ${cwd}`
})

test('use types directory from config as target folder', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'gen-types-dir')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const logger = createCapturingLogger()
  const context = createTestContext()

  await withWorkingDirectory(cwd, async () => {
    await applyMigrations(logger, configFile, [], context)
  })()

  const output = logger.getCaptured()
  assert.equal(output.includes('Generated type for Graph entity.'), true)

  await tstyche`--quiet --root ${cwd}`
})

test('generate types on start while considering types directory', async t => {
  const testDir = resolve(import.meta.dirname, '..', 'fixtures', 'auto-gen-types-dir')
  const cwd = await prepareTemporaryDirectory(t, testDir)
  const configFile = resolve(cwd, 'platformatic.db.json')

  const child = execa('node', [startPath, configFile], { cwd })
  t.after(async () => {
    await safeKill(child)
  })

  const splitter = split()
  child.stdout.pipe(splitter)

  let found = false
  for await (const data of splitter) {
    if (data.match(/(.*)Generated type for(.*)/)) {
      found = true
      break
    }
  }
  assert.equal(found, true)

  await setTimeout(100)

  await tstyche`--quiet --root ${cwd}`
})
