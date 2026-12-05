import sqlMapper from '@platformatic/sql-mapper'
import fastify from 'fastify'
import { deepEqual, equal } from 'node:assert/strict'
import { test } from 'node:test'
import sqlGraphQL from '../index.js'
import { clear, connInfo } from './helper.js'

// authors and posts share org_id, and the foreign key to authors repeats it:
// (author_id, org_id) REFERENCES authors (id, org_id). Two authors share an
// organization, so the org_id pair alone cannot name the author of a post.
// The third author has the id of the organization of the other two, so a
// lookup of posts.org_id by the id of an author would return their posts.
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
  await db.query(sql`INSERT INTO categories (id, name) VALUES (7, 'news');`)
  await db.query(sql`INSERT INTO authors (id, org_id, name) VALUES (101, 1, 'first'), (102, 1, 'second'), (1, 2, 'third');`)
  await db.query(sql`INSERT INTO posts (id, org_id, author_id, category_id, title) VALUES
    (11, 1, 101, 7, 'a'), (12, 1, 102, 7, 'b'), (13, 1, 102, NULL, 'c'), (21, 2, 1, NULL, 'd');`)
}

async function setup (t, mapperOptions = {}) {
  const app = fastify()
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createTables(db, sql)
    },
    ...mapperOptions
  })
  app.register(sqlGraphQL)
  t.after(() => app.close())
  await app.ready()
  return app
}

async function query (app, text) {
  const res = await app.inject({ method: 'POST', url: '/graphql', body: { query: text } })
  equal(res.statusCode, 200, res.body)
  const body = res.json()
  equal(body.errors, undefined, res.body)
  return body.data
}

async function typeFields (app, name) {
  const data = await query(app, `{ __type(name: "${name}") { fields { name type { name } } } }`)
  return Object.fromEntries(data.__type.fields.map(field => [field.name, field.type.name]))
}

test('by default every column of a composite foreign key is an object field', async t => {
  const app = await setup(t)

  deepEqual(await typeFields(app, 'Post'), {
    id: 'ID',
    title: 'String',
    author: 'Author',
    org: 'Author',
    category: 'Category'
  })
})

test('an ignored relation column stays a scalar field and is not resolved', async t => {
  const app = await setup(t, { ignoreRelationColumns: [{ column: 'org_id' }] })

  deepEqual(await typeFields(app, 'Post'), {
    id: 'ID',
    orgId: 'ID',
    title: 'String',
    author: 'Author',
    category: 'Category'
  })

  const { posts } = await query(app, '{ posts(orderBy: { field: id, direction: ASC }) { id orgId author { id name } category { id } } }')
  deepEqual(posts, [
    { id: '11', orgId: '1', author: { id: '101', name: 'first' }, category: { id: '7' } },
    { id: '12', orgId: '1', author: { id: '102', name: 'second' }, category: { id: '7' } },
    { id: '13', orgId: '1', author: { id: '102', name: 'second' }, category: null },
    { id: '21', orgId: '2', author: { id: '1', name: 'third' }, category: null }
  ])

  const { authors } = await query(app, '{ authors(orderBy: { field: id, direction: ASC }) { id posts(orderBy: { field: id, direction: ASC }) { id } } }')
  deepEqual(authors, [
    { id: '1', posts: [{ id: '21' }] },
    { id: '101', posts: [{ id: '11' }] },
    { id: '102', posts: [{ id: '12' }, { id: '13' }] }
  ])

  const { savePost } = await query(app, 'mutation { savePost(input: { id: 22, orgId: 2, authorId: 1, title: "e" }) { id orgId author { id } } }')
  deepEqual(savePost, { id: '22', orgId: '2', author: { id: '1' } })
})

test('ignoring every column of the key leaves no field to that table', async t => {
  const app = await setup(t, {
    ignoreRelationColumns: [{ column: 'org_id' }, { table: 'posts', column: 'author_id' }]
  })

  deepEqual(await typeFields(app, 'Post'), {
    id: 'ID',
    orgId: 'ID',
    authorId: 'ID',
    title: 'String',
    category: 'Category'
  })
  equal((await typeFields(app, 'Author')).posts, undefined)
  deepEqual((await query(app, '{ getPostById(id: 12) { authorId } }')).getPostById, { authorId: '102' })
})
