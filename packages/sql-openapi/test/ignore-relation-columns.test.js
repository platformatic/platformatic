import sqlMapper from '@platformatic/sql-mapper'
import camelcase from 'camelcase'
import fastify from 'fastify'
import { deepEqual, equal, match, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import sqlOpenAPI from '../index.js'
import { clear, connInfo, isSQLite } from './helper.js'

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

async function setup (t, mapperOptions = {}, openapiOptions = {}, fastifyOptions = {}) {
  const app = fastify(fastifyOptions)
  app.register(sqlMapper, {
    ...connInfo,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await createTables(db, sql)
    },
    ...mapperOptions
  })
  app.register(sqlOpenAPI, openapiOptions)
  t.after(() => app.close())
  await app.ready()
  return app
}

async function getJSON (app, url) {
  const res = await app.inject({ method: 'GET', url })
  equal(res.statusCode, 200, `GET ${url}: ${res.body}`)
  return res.json()
}

function navigationPaths (spec) {
  return Object.keys(spec.paths)
    .filter(path => /^\/(posts|authors|categories)\/\{id\}\/.+/.test(path))
    .sort()
}

// A logger that keeps the errors it is given, to read the router error that
// the plugin logs before it throws its own.
function errorLog () {
  const lines = []
  const logger = { level: 'error', stream: { write: line => lines.push(JSON.parse(line)) } }
  const duplicated = () => lines.filter(line => line.err?.code === 'FST_ERR_DUPLICATED_ROUTE').map(line => line.err.message)
  return { logger, duplicated }
}

function ids (rows) {
  return rows.map(row => Number(row.id)).sort((a, b) => a - b)
}

test('by default every column of a composite foreign key is navigated', async t => {
  const app = await setup(t)
  const spec = await getJSON(app, '/documentation/json')

  deepEqual(navigationPaths(spec), [
    '/authors/{id}/postAuthorId',
    '/authors/{id}/postOrgId',
    '/categories/{id}/posts',
    '/posts/{id}/author',
    '/posts/{id}/category',
    '/posts/{id}/org'
  ])
})

test('an ignored relation column is not navigated', async t => {
  const app = await setup(t, { ignoreRelationColumns: [{ column: 'org_id' }] })
  const spec = await getJSON(app, '/documentation/json')

  // The routes of org_id are gone and the others keep their names.
  deepEqual(navigationPaths(spec), [
    '/authors/{id}/postAuthorId',
    '/categories/{id}/posts',
    '/posts/{id}/author',
    '/posts/{id}/category'
  ])

  equal((await app.inject({ method: 'GET', url: '/posts/12/org' })).statusCode, 404)
  equal((await app.inject({ method: 'GET', url: '/authors/102/postOrgId' })).statusCode, 404)

  // The other column of the key and the ordinary foreign key are navigated.
  equal(Number((await getJSON(app, '/posts/11/author')).id), 101)
  equal(Number((await getJSON(app, '/posts/12/author')).id), 102)
  equal(Number((await getJSON(app, '/posts/21/author')).id), 1)
  equal(Number((await getJSON(app, '/posts/11/category')).id), 7)

  deepEqual(ids(await getJSON(app, '/authors/101/postAuthorId')), [11])
  deepEqual(ids(await getJSON(app, '/authors/102/postAuthorId')), [12, 13])
  deepEqual(ids(await getJSON(app, '/authors/1/postAuthorId')), [21])
  deepEqual(ids(await getJSON(app, '/categories/7/posts')), [11, 12])

  // The column stays a field that can be read, filtered and written.
  const post = await getJSON(app, '/posts/12')
  equal(Number(post.orgId), 1)
  equal(Number(post.authorId), 102)
  deepEqual(ids(await getJSON(app, '/posts?where.orgId.eq=1')), [11, 12, 13])

  const created = await app.inject({
    method: 'POST',
    url: '/posts',
    body: { id: 22, orgId: 2, authorId: 1, title: 'e' }
  })
  equal(created.statusCode, 200, created.body)
  equal(Number(created.json().orgId), 2)
  deepEqual(ids(await getJSON(app, '/authors/1/postAuthorId')), [21, 22])
})

test('the links of an ignored relation column are not published', async t => {
  const byDefault = await setup(t)
  const defaultSpec = await getJSON(byDefault, '/documentation/json')
  const defaultPostLinks = defaultSpec.paths['/posts/{id}'].get.responses[200].links
  const defaultAuthorLinks = defaultSpec.paths['/authors/{id}'].get.responses[200].links

  // Both columns write the same link, and the relation read last wins. The
  // order of the columns of a key is the one the database returns.
  const last = byDefault.platformatic.entities.post.relations.findLast(
    relation => relation.foreign_table_name === 'authors'
  )
  const lastField = camelcase(last.column_name)
  const lastForeignField = camelcase(last.foreign_column_name)
  deepEqual(defaultPostLinks.GetAuthorById.parameters, { id: `$response.body#/${lastField}` })
  deepEqual(defaultAuthorLinks.GetPosts.parameters, {
    [`where.${lastField}.eq`]: `$response.body#/${lastForeignField}`
  })
  await byDefault.close()

  const app = await setup(t, { ignoreRelationColumns: [{ column: 'org_id' }] })
  const spec = await getJSON(app, '/documentation/json')
  const postLinks = spec.paths['/posts/{id}'].get.responses[200].links
  const authorLinks = spec.paths['/authors/{id}'].get.responses[200].links

  deepEqual(postLinks.GetAuthorById.parameters, { id: '$response.body#/authorId' })
  deepEqual(postLinks.GetCategoryById.parameters, { id: '$response.body#/categoryId' })
  deepEqual(authorLinks.GetPosts.parameters, { 'where.authorId.eq': '$response.body#/id' })
})

test('ignoring every column of the key leaves no navigation to that table', async t => {
  const app = await setup(t, {
    ignoreRelationColumns: [{ column: 'org_id' }, { table: 'posts', column: 'author_id' }]
  })
  const spec = await getJSON(app, '/documentation/json')

  deepEqual(navigationPaths(spec), ['/categories/{id}/posts', '/posts/{id}/category'])
  equal(spec.paths['/posts/{id}'].get.responses[200].links.GetAuthorById, undefined)
  deepEqual(spec.paths['/authors/{id}'].get.responses[200].links, {})
  equal(Number((await getJSON(app, '/posts/12')).authorId), 102)
})

test('the routes of the relations keep the names they have by default', async t => {
  // authors has two foreign key columns whose routes are "posts" and "posts2":
  // the second has its number because of the first.
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    await db.query(sql`CREATE TABLE categories (
      id INTEGER PRIMARY KEY,
      name VARCHAR(42)
    );`)
    await db.query(sql`CREATE TABLE authors (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      posts INTEGER,
      posts_id INTEGER,
      UNIQUE (id, org_id),
      CONSTRAINT authors_posts_a_fk FOREIGN KEY (posts) REFERENCES categories (id),
      CONSTRAINT authors_posts_b_fk FOREIGN KEY (posts_id) REFERENCES categories (id)
    );`)
    await db.query(sql`CREATE TABLE posts2 (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      author_id INTEGER NOT NULL,
      CONSTRAINT posts2_author_fk FOREIGN KEY (author_id, org_id) REFERENCES authors (id, org_id)
    );`)
  }
  const allPaths = spec => Object.keys(spec.paths).filter(path => /\{id\}\/.+/.test(path)).sort()

  const byDefault = await setup(t, { onDatabaseLoad })
  const defaultPaths = allPaths(await getJSON(byDefault, '/documentation/json'))
  const forward = byDefault.platformatic.entities.author.relations.map(relation => relation.column_name)
  await byDefault.close()
  equal(defaultPaths.includes('/authors/{id}/posts'), true)
  equal(defaultPaths.includes('/authors/{id}/posts2'), true)

  // Ignoring org_id removes its two routes and renames nothing.
  const ignored = await setup(t, { onDatabaseLoad, ignoreRelationColumns: [{ column: 'org_id' }] })
  const ignoredPaths = allPaths(await getJSON(ignored, '/documentation/json'))
  await ignored.close()
  deepEqual(
    ignoredPaths,
    defaultPaths.filter(path => !/OrgId$/.test(path) && !/\/org$/.test(path))
  )
  equal(defaultPaths.length - ignoredPaths.length, 2)

  // Ignoring the first of the two columns leaves the second on its own route.
  // The schema of the first application is replayed, so that the columns are
  // read in the same order.
  const first = await setup(t, {
    onDatabaseLoad,
    dbschema: JSON.parse(JSON.stringify(byDefault.platformatic.dbschema)),
    ignoreRelationColumns: [{ table: 'authors', column: forward[0] }]
  })
  const firstPaths = allPaths(await getJSON(first, '/documentation/json'))
  equal(firstPaths.includes('/authors/{id}/posts'), false)
  equal(firstPaths.includes('/authors/{id}/posts2'), true)
})

test('a reverse route keeps its number when the relation before it is ignored', async t => {
  // The table post_author_id gives authors the reverse route "postAuthorId",
  // so the route of posts.author_id is "postAuthorId2".
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    await db.query(sql`CREATE TABLE authors (
      id INTEGER PRIMARY KEY
    );`)
    await db.query(sql`CREATE TABLE post_author_id (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER NOT NULL,
      CONSTRAINT post_author_id_owner_fk FOREIGN KEY (owner_id) REFERENCES authors (id)
    );`)
    await db.query(sql`CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      author_id INTEGER NOT NULL,
      reviewer_id INTEGER,
      CONSTRAINT posts_author_fk FOREIGN KEY (author_id) REFERENCES authors (id),
      CONSTRAINT posts_reviewer_fk FOREIGN KEY (reviewer_id) REFERENCES authors (id)
    );`)
    await db.query(sql`INSERT INTO authors (id) VALUES (101);`)
    await db.query(sql`INSERT INTO posts (id, author_id) VALUES (11, 101);`)
  }
  const authorPaths = spec =>
    Object.keys(spec.paths)
      .filter(path => /^\/authors\/\{id\}\/.+/.test(path))
      .sort()

  // The schema is replayed with post_author_id first, so that the order of the
  // tables, which gives the numbers, is the same on every database.
  const first = await setup(t, { onDatabaseLoad })
  const dbschema = JSON.parse(JSON.stringify(first.platformatic.dbschema))
  await first.close()
  const order = ['authors', 'post_author_id', 'posts']
  dbschema.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table))

  const byDefault = await setup(t, { onDatabaseLoad, dbschema: structuredClone(dbschema) })
  deepEqual(authorPaths(await getJSON(byDefault, '/documentation/json')), [
    '/authors/{id}/postAuthorId',
    '/authors/{id}/postAuthorId2',
    '/authors/{id}/postReviewerId'
  ])
  await byDefault.close()

  const app = await setup(t, {
    onDatabaseLoad,
    dbschema: structuredClone(dbschema),
    ignoreRelationColumns: [{ table: 'post_author_id', column: 'owner_id' }]
  })
  deepEqual(authorPaths(await getJSON(app, '/documentation/json')), [
    '/authors/{id}/postAuthorId2',
    '/authors/{id}/postReviewerId'
  ])
  deepEqual(ids(await getJSON(app, '/authors/101/postAuthorId2')), [11])
})

test('an ignored relation can reference a table that is not mapped', async t => {
  const app = await setup(t, {
    include: { posts: true, categories: true },
    ignoreRelationColumns: [
      { table: 'posts', column: 'org_id' },
      { table: 'posts', column: 'author_id' }
    ]
  })
  const spec = await getJSON(app, '/documentation/json')

  equal(app.platformatic.entities.author, undefined)
  deepEqual(navigationPaths(spec), ['/categories/{id}/posts', '/posts/{id}/category'])
  equal(Number((await getJSON(app, '/posts/12')).authorId), 102)
  equal(Number((await getJSON(app, '/posts/11/category')).id), 7)
})

test('an ignored relation can reference a table without naming its column', { skip: !isSQLite }, async t => {
  // SQLite accepts REFERENCES authors, and the mapper then reads no referenced column.
  const app = await setup(t, {
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      await db.query(sql`CREATE TABLE authors (
        id INTEGER PRIMARY KEY
      );`)
      await db.query(sql`CREATE TABLE posts (
        id INTEGER PRIMARY KEY,
        author_id INTEGER REFERENCES authors
      );`)
      await db.query(sql`INSERT INTO authors (id) VALUES (101);`)
      await db.query(sql`INSERT INTO posts (id, author_id) VALUES (11, 101);`)
    },
    ignoreRelationColumns: [{ table: 'posts', column: 'author_id' }]
  })
  const spec = await getJSON(app, '/documentation/json')

  deepEqual(navigationPaths(spec), [])
  equal(Number((await getJSON(app, '/posts/11')).authorId), 101)
})

test('countIgnoredRelations false names the reverse route as if the ignored relation did not exist', async t => {
  const app = await setup(t, { ignoreRelationColumns: [{ column: 'org_id' }] }, { countIgnoredRelations: false })
  const spec = await getJSON(app, '/documentation/json')

  deepEqual(navigationPaths(spec), [
    '/authors/{id}/posts',
    '/categories/{id}/posts',
    '/posts/{id}/author',
    '/posts/{id}/category'
  ])
  equal(spec.paths['/authors/{id}/posts'].get.operationId, 'getPostsForAuthor')

  deepEqual(ids(await getJSON(app, '/authors/101/posts')), [11])
  deepEqual(ids(await getJSON(app, '/authors/102/posts')), [12, 13])
  deepEqual(ids(await getJSON(app, '/authors/1/posts')), [21])
  equal((await app.inject({ method: 'GET', url: '/authors/102/postAuthorId' })).statusCode, 404)
  equal((await app.inject({ method: 'GET', url: '/authors/102/postOrgId' })).statusCode, 404)
})

test('countIgnoredRelations false gives the plain name whichever column of the key is ignored', async t => {
  for (const [column, forward] of [
    ['org_id', '/posts/{id}/author'],
    ['author_id', '/posts/{id}/org']
  ]) {
    const app = await setup(t, { ignoreRelationColumns: [{ column }] }, { countIgnoredRelations: false })
    const spec = await getJSON(app, '/documentation/json')

    deepEqual(
      navigationPaths(spec),
      ['/authors/{id}/posts', '/categories/{id}/posts', forward, '/posts/{id}/category'].sort(),
      column
    )
    await app.close()
  }
})

test('countIgnoredRelations true or left out gives the same document', async t => {
  const mapperOptions = { ignoreRelationColumns: [{ column: 'org_id' }] }
  const leftOut = await setup(t, mapperOptions)
  const explicit = await setup(t, mapperOptions, { countIgnoredRelations: true })

  deepEqual(await getJSON(explicit, '/documentation/json'), await getJSON(leftOut, '/documentation/json'))
})

test('countIgnoredRelations false changes no path when no relation is ignored', async t => {
  const byDefault = await setup(t)
  const withOption = await setup(t, {}, { countIgnoredRelations: false })

  deepEqual(
    navigationPaths(await getJSON(withOption, '/documentation/json')),
    navigationPaths(await getJSON(byDefault, '/documentation/json'))
  )
})

test('countIgnoredRelations false leaves no route when every column of the key is ignored', async t => {
  const app = await setup(
    t,
    { ignoreRelationColumns: [{ column: 'org_id' }, { table: 'posts', column: 'author_id' }] },
    { countIgnoredRelations: false }
  )

  deepEqual(navigationPaths(await getJSON(app, '/documentation/json')), ['/categories/{id}/posts', '/posts/{id}/category'])
})

test('countIgnoredRelations false keeps the column names while two relations to the table are navigated', async t => {
  // posts has three relations to authors: author_id and org_id from the
  // composite key, and reviewer_id.
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    await db.query(sql`CREATE TABLE authors (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      UNIQUE (id, org_id)
    );`)
    await db.query(sql`CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      author_id INTEGER NOT NULL,
      reviewer_id INTEGER,
      CONSTRAINT posts_author_fk FOREIGN KEY (author_id, org_id) REFERENCES authors (id, org_id),
      CONSTRAINT posts_reviewer_fk FOREIGN KEY (reviewer_id) REFERENCES authors (id)
    );`)
  }
  const app = await setup(
    t,
    { onDatabaseLoad, ignoreRelationColumns: [{ column: 'org_id' }] },
    { countIgnoredRelations: false }
  )
  const spec = await getJSON(app, '/documentation/json')

  deepEqual(
    Object.keys(spec.paths).filter(path => /^\/authors\/\{id\}\/.+/.test(path)).sort(),
    ['/authors/{id}/postAuthorId', '/authors/{id}/postReviewerId']
  )
})

// The tables of 'a reverse route keeps its number when the relation before it
// is ignored', replayed in a fixed order: post_author_id gives authors the
// reverse route "postAuthorId", so the route of posts.author_id is
// "postAuthorId2" by default.
async function numberedSetup (t, mapperOptions, openapiOptions, order = ['authors', 'post_author_id', 'posts']) {
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    await db.query(sql`CREATE TABLE authors (
      id INTEGER PRIMARY KEY
    );`)
    await db.query(sql`CREATE TABLE post_author_id (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER NOT NULL,
      CONSTRAINT post_author_id_owner_fk FOREIGN KEY (owner_id) REFERENCES authors (id)
    );`)
    await db.query(sql`CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      author_id INTEGER NOT NULL,
      reviewer_id INTEGER,
      CONSTRAINT posts_author_fk FOREIGN KEY (author_id) REFERENCES authors (id),
      CONSTRAINT posts_reviewer_fk FOREIGN KEY (reviewer_id) REFERENCES authors (id)
    );`)
    await db.query(sql`INSERT INTO authors (id) VALUES (101);`)
    await db.query(sql`INSERT INTO posts (id, author_id) VALUES (11, 101);`)
  }
  const first = await setup(t, { onDatabaseLoad })
  const dbschema = JSON.parse(JSON.stringify(first.platformatic.dbschema))
  await first.close()
  dbschema.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table))
  return setup(t, { onDatabaseLoad, dbschema, ...mapperOptions }, openapiOptions)
}

function authorPaths (spec) {
  return Object.keys(spec.paths)
    .filter(path => /^\/authors\/\{id\}\/.+/.test(path))
    .sort()
}

test('countIgnoredRelations false renames a route that has a number by default', async t => {
  const mapperOptions = { ignoreRelationColumns: [{ table: 'posts', column: 'reviewer_id' }] }
  const byDefault = await numberedSetup(t, mapperOptions)
  deepEqual(authorPaths(await getJSON(byDefault, '/documentation/json')), [
    '/authors/{id}/postAuthorId',
    '/authors/{id}/postAuthorId2'
  ])
  await byDefault.close()

  const app = await numberedSetup(t, mapperOptions, { countIgnoredRelations: false })
  deepEqual(authorPaths(await getJSON(app, '/documentation/json')), [
    '/authors/{id}/postAuthorId',
    '/authors/{id}/posts'
  ])
  deepEqual(ids(await getJSON(app, '/authors/101/posts')), [11])
  await app.close()

  // An ignoreRoutes entry written for the numbered default path still hides it.
  const hidden = await numberedSetup(t, mapperOptions, {
    countIgnoredRelations: false,
    ignoreRoutes: [{ method: 'GET', path: '/authors/{id}/postAuthorId2' }]
  })
  deepEqual(authorPaths(await getJSON(hidden, '/documentation/json')), ['/authors/{id}/postAuthorId'])
  equal((await hidden.inject({ method: 'GET', url: '/authors/101/posts' })).statusCode, 404)
})

test('countIgnoredRelations false keeps the number of the route of a single foreign key', async t => {
  // With posts first, the route of post_author_id.owner_id, its only foreign
  // key, is "postAuthorId2": it has the name of its table and a number.
  const order = ['authors', 'posts', 'post_author_id']
  const byDefault = await numberedSetup(t, {}, {}, order)
  const defaultPaths = authorPaths(await getJSON(byDefault, '/documentation/json'))
  await byDefault.close()
  deepEqual(defaultPaths, ['/authors/{id}/postAuthorId', '/authors/{id}/postAuthorId2', '/authors/{id}/postReviewerId'])

  const app = await numberedSetup(t, {}, { countIgnoredRelations: false }, order)
  deepEqual(authorPaths(await getJSON(app, '/documentation/json')), defaultPaths)
  await app.close()

  // With posts.reviewer_id ignored, posts.author_id takes the plain name and
  // the route of post_author_id keeps its number.
  const renamed = await numberedSetup(
    t,
    { ignoreRelationColumns: [{ table: 'posts', column: 'reviewer_id' }] },
    { countIgnoredRelations: false },
    order
  )
  deepEqual(authorPaths(await getJSON(renamed, '/documentation/json')), [
    '/authors/{id}/postAuthorId2',
    '/authors/{id}/posts'
  ])
})

test('an ignoreRoutes entry hides a renamed reverse route by its default or its new path', async t => {
  const mapperOptions = { ignoreRelationColumns: [{ column: 'org_id' }] }
  for (const path of ['/authors/{id}/postAuthorId', '/authors/{id}/posts']) {
    const app = await setup(t, mapperOptions, {
      countIgnoredRelations: false,
      ignoreRoutes: [{ method: 'GET', path }]
    })
    const spec = await getJSON(app, '/documentation/json')

    deepEqual(navigationPaths(spec), ['/categories/{id}/posts', '/posts/{id}/author', '/posts/{id}/category'], path)
    equal((await app.inject({ method: 'GET', url: '/authors/102/posts' })).statusCode, 404, path)
    await app.close()
  }

  // A reverse route that was not renamed is not hidden by a column name path.
  const app = await setup(t, mapperOptions, {
    countIgnoredRelations: false,
    ignoreRoutes: [{ method: 'GET', path: '/categories/{id}/postCategoryId' }]
  })
  deepEqual(ids(await getJSON(app, '/categories/7/posts')), [11, 12])
})

test('the router refuses a new name that is the path of a forward route', async t => {
  // authors.posts_id gives authors a route /authors/{id}/posts of its own,
  // the path the renamed reverse route of posts.author_id would take.
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    await db.query(sql`CREATE TABLE categories (
      id INTEGER PRIMARY KEY
    );`)
    await db.query(sql`CREATE TABLE authors (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      posts_id INTEGER,
      UNIQUE (id, org_id),
      CONSTRAINT authors_posts_fk FOREIGN KEY (posts_id) REFERENCES categories (id)
    );`)
    await db.query(sql`CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      author_id INTEGER NOT NULL,
      CONSTRAINT posts_author_fk FOREIGN KEY (author_id, org_id) REFERENCES authors (id, org_id)
    );`)
  }

  const mapperOptions = { onDatabaseLoad, ignoreRelationColumns: [{ column: 'org_id' }] }
  const byDefault = await setup(t, mapperOptions)
  deepEqual(navigationPaths(await getJSON(byDefault, '/documentation/json')), [
    '/authors/{id}/postAuthorId',
    '/authors/{id}/posts',
    '/categories/{id}/authors',
    '/posts/{id}/author'
  ])
  await byDefault.close()

  // The renamed reverse route is registered first, so the forward route is
  // the one the router refuses.
  const log = errorLog()
  await rejects(setup(t, mapperOptions, { countIgnoredRelations: false }, { logger: log.logger }), {
    code: 'PLT_SQL_OPENAPI_UNABLE_CREATE_ROUTE_FOR_PK_COL_RELATIONSHIP'
  })
  equal(log.duplicated().length, 1)
  match(log.duplicated()[0], /GET.*\/authors\/:id\/posts/)

  // An ignoreRoutes entry for the default path hides the renamed route, and
  // the forward route keeps the path.
  const hidden = await setup(t, mapperOptions, {
    countIgnoredRelations: false,
    ignoreRoutes: [{ method: 'GET', path: '/authors/{id}/postAuthorId' }]
  })
  const hiddenSpec = await getJSON(hidden, '/documentation/json')
  equal(hiddenSpec.paths['/authors/{id}/posts'].get.operationId, 'getCategoryForAuthor')
  await hidden.close()

  // With authors.posts_id ignored too, its route is gone and the name is free.
  const free = await setup(
    t,
    { onDatabaseLoad, ignoreRelationColumns: [{ column: 'org_id' }, { table: 'authors', column: 'posts_id' }] },
    { countIgnoredRelations: false }
  )
  deepEqual(navigationPaths(await getJSON(free, '/documentation/json')), ['/authors/{id}/posts', '/posts/{id}/author'])
  await free.close()

  // With ignoreAllReverseRoutes there are no reverse routes to name.
  const none = await setup(t, mapperOptions, { countIgnoredRelations: false, ignoreAllReverseRoutes: true })
  deepEqual(navigationPaths(await getJSON(none, '/documentation/json')), [])
})

test('the router refuses a new name that is the path of another reverse route', async t => {
  // post_author_id has two relations to authors, so with owner_id ignored its
  // reverse route would be "postAuthorId", the route of posts.author_id. The
  // two orders of the tables give the two orders of the reverse routes.
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    await db.query(sql`CREATE TABLE authors (
      id INTEGER PRIMARY KEY
    );`)
    await db.query(sql`CREATE TABLE post_author_id (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER,
      editor_id INTEGER,
      CONSTRAINT post_author_id_owner_fk FOREIGN KEY (owner_id) REFERENCES authors (id),
      CONSTRAINT post_author_id_editor_fk FOREIGN KEY (editor_id) REFERENCES authors (id)
    );`)
    await db.query(sql`CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      author_id INTEGER,
      reviewer_id INTEGER,
      CONSTRAINT posts_author_fk FOREIGN KEY (author_id) REFERENCES authors (id),
      CONSTRAINT posts_reviewer_fk FOREIGN KEY (reviewer_id) REFERENCES authors (id)
    );`)
  }
  const first = await setup(t, { onDatabaseLoad })
  const captured = JSON.parse(JSON.stringify(first.platformatic.dbschema))
  await first.close()

  for (const order of [
    ['authors', 'post_author_id', 'posts'],
    ['authors', 'posts', 'post_author_id']
  ]) {
    const mapperOptions = () => {
      const dbschema = structuredClone(captured)
      dbschema.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table))
      return { onDatabaseLoad, dbschema, ignoreRelationColumns: [{ table: 'post_author_id', column: 'owner_id' }] }
    }

    const byDefault = await setup(t, mapperOptions())
    equal(authorPaths(await getJSON(byDefault, '/documentation/json')).includes('/authors/{id}/postAuthorId'), true)
    await byDefault.close()

    const log = errorLog()
    await rejects(
      setup(t, mapperOptions(), { countIgnoredRelations: false }, { logger: log.logger }),
      { code: 'PLT_SQL_OPENAPI_UNABLE_CREATE_ROUTE_FOR_REVERSE_RELATIONSHIP' },
      order.join(',')
    )
    equal(log.duplicated().length, 1, order.join(','))
    match(log.duplicated()[0], /GET.*\/authors\/:id\/postAuthorId\b/, order.join(','))

    // With posts.author_id ignored too, it has no route and the name is free.
    const options = mapperOptions()
    options.ignoreRelationColumns.push({ table: 'posts', column: 'author_id' })
    const free = await setup(t, options, { countIgnoredRelations: false })
    deepEqual(
      authorPaths(await getJSON(free, '/documentation/json')),
      ['/authors/{id}/postAuthorId', '/authors/{id}/posts'],
      order.join(',')
    )
    await free.close()
  }
})

test('the router decides a collision that differs only in case', { skip: !isSQLite }, async t => {
  // authors.Posts_id gives authors the forward route /authors/{id}/Posts. The
  // renamed reverse route /authors/{id}/posts meets it only when the router
  // ignores case.
  async function onDatabaseLoad (db, sql) {
    await clear(db, sql)
    await db.query(sql`CREATE TABLE categories (
      id INTEGER PRIMARY KEY
    );`)
    await db.query(sql`CREATE TABLE authors (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      Posts_id INTEGER,
      UNIQUE (id, org_id),
      CONSTRAINT authors_posts_fk FOREIGN KEY (Posts_id) REFERENCES categories (id)
    );`)
    await db.query(sql`CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      author_id INTEGER NOT NULL,
      CONSTRAINT posts_author_fk FOREIGN KEY (author_id, org_id) REFERENCES authors (id, org_id)
    );`)
  }
  const mapperOptions = { onDatabaseLoad, ignoreRelationColumns: [{ column: 'org_id' }] }

  const sensitive = await setup(t, mapperOptions, { countIgnoredRelations: false })
  deepEqual(navigationPaths(await getJSON(sensitive, '/documentation/json')), [
    '/authors/{id}/Posts',
    '/authors/{id}/posts',
    '/categories/{id}/authors',
    '/posts/{id}/author'
  ])
  await sensitive.close()

  const log = errorLog()
  await rejects(
    setup(t, mapperOptions, { countIgnoredRelations: false }, { logger: log.logger, routerOptions: { caseSensitive: false } }),
    { code: 'PLT_SQL_OPENAPI_UNABLE_CREATE_ROUTE_FOR_PK_COL_RELATIONSHIP' }
  )
  equal(log.duplicated().length, 1)
})
