import { deepEqual, equal } from 'node:assert'
import { test } from 'node:test'
import { connect } from '../index.js'
import { clear, connInfo, isMariaDB, isMysql, isSQLite } from './helper.js'

const fakeLogger = {
  trace: () => {},
  error: () => {}
}

async function setup (t, createTable) {
  return connect({
    connectionString: connInfo.connectionString,
    log: fakeLogger,
    async onDatabaseLoad (db, sql) {
      await clear(db, sql)
      t.after(async () => {
        await clear(db, sql)
        db.dispose()
      })
      await db.query(createTable(sql))
    },
    ignore: {},
    hooks: {}
  })
}

function createPages (sql) {
  return isSQLite
    ? sql`CREATE TABLE pages (id INTEGER PRIMARY KEY, title VARCHAR(42));`
    : sql`CREATE TABLE pages (id SERIAL PRIMARY KEY, title VARCHAR(42));`
}

test('insert returns the inserted rows when their ids are lower than the existing ones', async t => {
  const { entities } = await setup(t, createPages)
  await entities.page.insert({ inputs: [{ id: 10, title: 'old 10' }, { id: 11, title: 'old 11' }] })

  const inputs = [{ id: 2, title: 'two' }, { id: 1, title: 'one' }]
  deepEqual(await entities.page.insert({ inputs }), [{ id: '2', title: 'two' }, { id: '1', title: 'one' }])
})

test('insert returns all the inserted rows of a large input', async t => {
  const { entities } = await setup(t, createPages)

  const inputs = Array.from({ length: 1001 }, (_, i) => ({ id: String(1001 - i), title: `page ${i}` }))
  deepEqual(await entities.page.insert({ inputs }), inputs)
})

test('insert returns the inserted rows when only some of them have an id', { skip: !isMysql }, async t => {
  const { entities } = await setup(t, createPages)
  await entities.page.insert({ inputs: [{ id: 10, title: 'old 10' }] })

  const inputs = [{ title: 'a' }, { id: 1, title: 'one' }, { title: 'b' }, { id: 0, title: 'c' }]
  deepEqual(await entities.page.insert({ inputs }), [
    { id: '11', title: 'a' },
    { id: '1', title: 'one' },
    { id: '12', title: 'b' },
    { id: '13', title: 'c' }
  ])
})

test('insert keeps the order of the inputs when the primary key is not requested', async t => {
  const { entities } = await setup(t, createPages)

  const inputs = [{ title: 'a' }, { title: 'b' }, { title: 'c' }]
  deepEqual(await entities.page.insert({ inputs, fields: ['title'] }), inputs)
})

test('insert returns the inserted rows with a composite primary key', async t => {
  const { entities } = await setup(t, sql => sql`CREATE TABLE order_lines (
    order_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    title VARCHAR(42),
    PRIMARY KEY (order_id, position)
  );`)
  await entities.orderLine.insert({
    inputs: [{ orderId: 2, position: 0, title: 'old' }, { orderId: 2, position: 1, title: 'old' }]
  })

  const inputs = [{ orderId: 1, position: 1, title: 'second' }, { orderId: 1, position: 0, title: 'first' }]
  deepEqual(await entities.orderLine.insert({ inputs }), [
    { orderId: '1', position: '1', title: 'second' },
    { orderId: '1', position: '0', title: 'first' }
  ])
})

test('insert returns the inserted rows with a uuid primary key', async t => {
  const { entities } = await setup(t, sql => isMysql && !isMariaDB
    ? sql`CREATE TABLE pages (page_id CHAR(36) PRIMARY KEY, title VARCHAR(42));`
    : sql`CREATE TABLE pages (page_id uuid PRIMARY KEY, title VARCHAR(42));`)
  await entities.page.insert({ inputs: [{ pageId: 'ffffffff-ffff-4fff-bfff-ffffffffffff', title: 'old' }] })

  const inputs = [
    { pageId: '22222222-2222-4222-a222-222222222222', title: 'a' },
    { pageId: '11111111-1111-4111-a111-111111111111', title: 'b' }
  ]
  deepEqual(await entities.page.insert({ inputs }), inputs)
})

test('insert returns the inserted rows with a server-side uuid default', { skip: !isMariaDB }, async t => {
  const { entities } = await setup(t, sql => sql`CREATE TABLE pages (
    page_id uuid PRIMARY KEY DEFAULT UUID(),
    title VARCHAR(42)
  );`)
  await entities.page.insert({ inputs: [{ pageId: 'ffffffff-ffff-4fff-bfff-ffffffffffff', title: 'old' }] })

  const rows = await entities.page.insert({ inputs: [{ title: 'a' }, { title: 'b' }] })
  deepEqual(rows.map(row => row.title), ['a', 'b'])
  for (const { pageId, title } of rows) {
    const stored = await entities.page.find({ where: { pageId: { eq: pageId } } })
    equal(stored[0].title, title)
  }
})

test('insert returns the inserted rows when a given id is 0', async t => {
  const { entities } = await setup(t, sql => sql`CREATE TABLE pages (code VARCHAR(10) PRIMARY KEY, title VARCHAR(42));`)
  await entities.page.insert({ inputs: [{ code: '9', title: 'old' }] })

  const inputs = [{ code: '1', title: 'one' }, { code: '0', title: 'zero' }]
  deepEqual(await entities.page.insert({ inputs }), inputs)
})

test('insert returns all the inserted rows when the database changes a given key', { skip: !isMysql }, async t => {
  const { entities } = await setup(t, sql => sql`CREATE TABLE readings (
    sensor INTEGER NOT NULL,
    taken_at DATETIME NOT NULL,
    title VARCHAR(42),
    PRIMARY KEY (sensor, taken_at)
  );`)

  // DATETIME has no milliseconds, so the first and last rows can't be found by the given key
  const rows = await entities.reading.insert({
    inputs: [
      { sensor: 1, takenAt: new Date('2024-01-01T00:00:00.700Z'), title: 'a' },
      { sensor: 2, takenAt: new Date('2024-01-01T00:00:00.000Z'), title: 'b' },
      { sensor: 3, takenAt: new Date('2024-01-01T00:00:00.700Z'), title: 'c' }
    ]
  })
  deepEqual(rows.map(({ sensor, title }) => ({ sensor, title })), [
    { sensor: '1', title: 'a' },
    { sensor: '2', title: 'b' },
    { sensor: '3', title: 'c' }
  ])
})
