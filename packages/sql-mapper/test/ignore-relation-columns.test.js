import { deepEqual, equal, ok, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { connect } from '../index.js'
import { clear, connInfo, isPg } from './helper.js'

const fakeLogger = {
  trace: () => {},
  error: () => {},
  warn: () => {}
}

// authors, posts and comments share org_id, and the foreign keys to authors repeat it:
// (author_id, org_id) REFERENCES authors (id, org_id). The org_id pair of such
// a key names no single author. posts.category_id is an ordinary foreign key.
async function createTables (db, sql) {
  await db.query(sql`CREATE TABLE categories (
    id INTEGER PRIMARY KEY,
    name VARCHAR(42)
  );`)
  await db.query(sql`CREATE TABLE authors (
    id INTEGER PRIMARY KEY,
    org_id INTEGER NOT NULL,
    name VARCHAR(42),
    UNIQUE (id, org_id)
  );`)
  await db.query(sql`CREATE TABLE posts (
    id INTEGER PRIMARY KEY,
    org_id INTEGER NOT NULL,
    author_id INTEGER NOT NULL,
    category_id INTEGER,
    title VARCHAR(42),
    CONSTRAINT posts_author_fk FOREIGN KEY (author_id, org_id) REFERENCES authors (id, org_id),
    CONSTRAINT posts_category_fk FOREIGN KEY (category_id) REFERENCES categories (id)
  );`)
  await db.query(sql`CREATE TABLE comments (
    id INTEGER PRIMARY KEY,
    org_id INTEGER NOT NULL,
    author_id INTEGER NOT NULL,
    body VARCHAR(42),
    CONSTRAINT comments_author_fk FOREIGN KEY (author_id, org_id) REFERENCES authors (id, org_id)
  );`)
}

async function setup (t, options = {}) {
  const mapper = await connect({
    ...connInfo,
    log: fakeLogger,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createTables(db, sql)
    },
    ...options
  })
  t.after(async () => {
    await clear(mapper.db, mapper.sql)
    await mapper.db.dispose()
  })
  return mapper
}

function ignoredColumns (entity) {
  return entity.relations
    .filter(relation => relation.ignored === true)
    .map(relation => relation.column_name)
    .sort()
}

function relationColumns (entity) {
  return entity.relations.map(relation => relation.column_name).sort()
}

test('no relation is marked without ignoreRelationColumns', async t => {
  const mapper = await setup(t)

  deepEqual(relationColumns(mapper.entities.post), ['author_id', 'category_id', 'org_id'])
  deepEqual(ignoredColumns(mapper.entities.post), [])
  deepEqual(ignoredColumns(mapper.entities.comment), [])
  for (const relation of mapper.entities.post.relations) {
    equal(Object.hasOwn(relation, 'ignored'), false)
  }
})

test('an entry without a table marks the column in every table and keeps the foreign key', async t => {
  const mapper = await setup(t, { ignoreRelationColumns: [{ column: 'org_id' }] })
  const { post, comment } = mapper.entities

  deepEqual(relationColumns(post), ['author_id', 'category_id', 'org_id'])
  deepEqual(ignoredColumns(post), ['org_id'])
  deepEqual(ignoredColumns(comment), ['org_id'])

  equal(post.fields.org_id.foreignKey, true)
  equal(post.fields.author_id.foreignKey, true)
  equal(post.fields.author_id.stringifyOutput, true)
  equal(post.fields.org_id.stringifyOutput, undefined)

  await mapper.entities.author.save({ input: { id: 101, orgId: 1, name: 'first' } })
  const saved = await post.save({ input: { id: 1, orgId: 1, authorId: 101, title: 'hello' } })
  equal(Number(saved.orgId), 1)
  equal(Number(saved.authorId), 101)
})

test('a table whose every foreign key column is ignored keeps its foreign key', async t => {
  // Only authors and comments are mapped, so that no other foreign key holds
  // the authors back in the order of the clean up.
  const mapper = await setup(t, {
    ignore: { posts: true, categories: true },
    ignoreRelationColumns: [
      { table: 'comments', column: 'org_id' },
      { table: 'comments', column: 'author_id' }
    ]
  })
  const { author, comment } = mapper.entities
  deepEqual(Object.keys(mapper.entities).sort(), ['author', 'comment'])

  deepEqual(ignoredColumns(comment), ['author_id', 'org_id'])
  equal(comment.fields.author_id.foreignKey, true)
  equal(comment.fields.org_id.foreignKey, true)

  // A foreign key to a primary key is still returned as a string.
  await author.save({ input: { id: 101, orgId: 1, name: 'first' } })
  const saved = await comment.save({ input: { id: 1, orgId: 1, authorId: 101, body: 'hello' } })
  equal(saved.authorId, '101')
  // The column of an ignored relation is still accepted by its database name.
  const [found] = await comment.find({ fields: ['id', 'author_id'] })
  equal(found.authorId, '101')

  // The clean up still deletes the comments before the authors they reference.
  await mapper.cleanUpAllEntities()
  deepEqual(await comment.find(), [])
  deepEqual(await author.find(), [])
})

test('an entry for a foreign key that made no relation is accepted', async t => {
  const tableIgnored = await setup(t, {
    ignore: { comments: true },
    ignoreRelationColumns: [{ table: 'comments', column: 'org_id' }, { column: 'org_id' }]
  })
  equal(tableIgnored.entities.comment, undefined)
  deepEqual(ignoredColumns(tableIgnored.entities.post), ['org_id'])

  const columnIgnored = await setup(t, {
    ignore: { comments: { org_id: true } },
    ignoreRelationColumns: [{ table: 'comments', column: 'org_id' }]
  })
  deepEqual(relationColumns(columnIgnored.entities.comment), ['author_id'])
  deepEqual(ignoredColumns(columnIgnored.entities.comment), [])

  const notIncluded = await setup(t, {
    include: { authors: true, categories: true, posts: true },
    ignoreRelationColumns: [{ table: 'comments', column: 'org_id' }]
  })
  equal(notIncluded.entities.comment, undefined)
  deepEqual(ignoredColumns(notIncluded.entities.post), [])
})

test('an entry with a table marks that table only', async t => {
  const mapper = await setup(t, { ignoreRelationColumns: [{ table: 'posts', column: 'org_id' }] })

  deepEqual(ignoredColumns(mapper.entities.post), ['org_id'])
  deepEqual(ignoredColumns(mapper.entities.comment), [])
})

test('a repeated entry marks the relation once', async t => {
  const mapper = await setup(t, {
    ignoreRelationColumns: [{ column: 'org_id' }, { table: 'posts', column: 'org_id' }, { column: 'org_id' }]
  })

  deepEqual(ignoredColumns(mapper.entities.post), ['org_id'])
  deepEqual(relationColumns(mapper.entities.post), ['author_id', 'category_id', 'org_id'])
})

test('the mark is not written into the database schema', async t => {
  const mapper = await setup(t, { ignoreRelationColumns: [{ column: 'org_id' }] })

  equal(JSON.stringify(mapper.dbschema).includes('"ignored"'), false)

  // A schema stored with the option replays without it, and the other way round.
  const dbschema = JSON.parse(JSON.stringify(mapper.dbschema))
  const plain = await connect({ ...connInfo, log: fakeLogger, dbschema: structuredClone(dbschema) })
  t.after(() => plain.db.dispose())
  deepEqual(ignoredColumns(plain.entities.post), [])

  const marked = await connect({
    ...connInfo,
    log: fakeLogger,
    dbschema: structuredClone(dbschema),
    ignoreRelationColumns: [{ table: 'posts', column: 'org_id' }]
  })
  t.after(() => marked.db.dispose())
  deepEqual(ignoredColumns(marked.entities.post), ['org_id'])
  deepEqual(ignoredColumns(marked.entities.comment), [])
})

for (const [title, entry] of [
  ['a column that does not exist', { column: 'missing_id' }],
  ['a column that is not a foreign key', { table: 'posts', column: 'title' }],
  ['a primary key column that is not a foreign key', { table: 'posts', column: 'id' }],
  ['a table that does not exist', { table: 'missing', column: 'org_id' }],
  ['a table that does not hold the column', { table: 'categories', column: 'org_id' }]
]) {
  test(`an entry for ${title} fails the connection`, async t => {
    await rejects(setup(t, { ignoreRelationColumns: [entry] }).then(mapper => mapper.db.dispose()), err => {
      equal(err.code, 'PLT_SQL_MAPPER_IGNORED_RELATION_COLUMN_NOT_FOUND')
      ok(err.message.includes(`"column":"${entry.column}"`), err.message)
      return true
    })
  })
}

for (const [title, value] of [
  ['an entry with a misspelled key', [{ column: 'org_id', tabel: 'posts' }]],
  ['an entry without a column', [{ table: 'posts' }]],
  ['an entry whose schema is not a string', [{ column: 'org_id', schema: null }]],
  ['an entry whose table is not a string', [{ column: 'org_id', table: 1 }]],
  ['an entry whose column cannot be written as JSON', [{ column: 1n }]],
  ['an entry that is not an object', [null]],
  ['a value that is not a list', '']
]) {
  test(`${title} fails the connection`, async t => {
    await rejects(setup(t, { ignoreRelationColumns: value }).then(mapper => mapper.db.dispose()), err => {
      equal(err.code, 'PLT_SQL_MAPPER_IGNORED_RELATION_COLUMN_INVALID')
      ok(err.message.includes(inspect(Array.isArray(value) ? value[0] : value)), err.message)
      return true
    })
  })
}

test('a column in two foreign keys has both of its relations marked', async t => {
  const mapper = await connect({
    ...connInfo,
    log: fakeLogger,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createTables(db, sql)
      await db.query(sql`CREATE TABLE reviews (
        id INTEGER PRIMARY KEY,
        subject_id INTEGER NOT NULL,
        CONSTRAINT reviews_author_fk FOREIGN KEY (subject_id) REFERENCES authors (id),
        CONSTRAINT reviews_category_fk FOREIGN KEY (subject_id) REFERENCES categories (id)
      );`)
    },
    ignoreRelationColumns: [{ table: 'reviews', column: 'subject_id' }]
  })
  t.after(async () => {
    await clear(mapper.db, mapper.sql)
    await mapper.db.dispose()
  })

  deepEqual(
    mapper.entities.review.relations.map(relation => [relation.foreign_table_name, relation.ignored]).sort(),
    [
      ['authors', true],
      ['categories', true]
    ]
  )
})

test('a table found in two schemas needs the schema', { skip: !isPg }, async t => {
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    for (const schema of ['test1', 'test2']) {
      await db.query(sql`CREATE SCHEMA IF NOT EXISTS ${sql.ident(schema)};`)
      await db.query(sql`CREATE TABLE ${sql.ident(schema)}.authors (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL,
        UNIQUE (id, org_id)
      );`)
      await db.query(sql`CREATE TABLE ${sql.ident(schema)}.posts (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL,
        author_id INTEGER NOT NULL,
        FOREIGN KEY (author_id, org_id) REFERENCES ${sql.ident(schema)}.authors (id, org_id)
      );`)
    }
  }
  const options = { ...connInfo, log: fakeLogger, onDatabaseLoad, schema: ['test1', 'test2'] }

  await rejects(connect({ ...options, ignoreRelationColumns: [{ table: 'posts', column: 'org_id' }] }), err => {
    equal(err.code, 'PLT_SQL_MAPPER_IGNORED_RELATION_COLUMN_AMBIGUOUS')
    ok(err.message.includes('test1, test2'), err.message)
    return true
  })
  // Without a table the schema alone narrows the entry.
  const oneSchema = await connect({ ...options, ignoreRelationColumns: [{ schema: 'test1', column: 'org_id' }] })
  t.after(() => oneSchema.db.dispose())
  deepEqual(ignoredColumns(oneSchema.entities.test1Post), ['org_id'])
  deepEqual(ignoredColumns(oneSchema.entities.test2Post), [])

  const mapper = await connect({
    ...options,
    ignoreRelationColumns: [{ schema: 'test2', table: 'posts', column: 'org_id' }]
  })
  t.after(async () => {
    await clear(mapper.db, mapper.sql)
    await mapper.db.dispose()
  })
  deepEqual(ignoredColumns(mapper.entities.test1Post), [])
  deepEqual(ignoredColumns(mapper.entities.test2Post), ['org_id'])

  const everySchema = await connect({ ...options, ignoreRelationColumns: [{ column: 'org_id' }] })
  t.after(() => everySchema.db.dispose())
  deepEqual(ignoredColumns(everySchema.entities.test1Post), ['org_id'])
  deepEqual(ignoredColumns(everySchema.entities.test2Post), ['org_id'])
})
