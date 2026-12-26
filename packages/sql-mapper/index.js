import { findNearestString } from '@platformatic/foundation'
import fp from 'fastify-plugin'
import { access, constants } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { inspect } from 'node:util'
import { setupCache } from './lib/cache.js'
import { buildCleanUp } from './lib/clean-up.js'
import { getConnectionInfo } from './lib/connection-info.js'
import { buildEntity } from './lib/entity.js'
import {
  CannotAccessDatabaseFileError,
  CannotFindEntityError,
  ConnectionStringRequiredError,
  IgnoredRelationColumnAmbiguousError,
  IgnoredRelationColumnInvalidError,
  IgnoredRelationColumnNotFoundError,
  SpecifyProtocolError,
  TableMustBeAStringError
} from './lib/errors.js'
import * as queriesFactory from './lib/queries/index.js'
import { setupTelemetry } from './lib/telemetry.js'
import { areSchemasSupported } from './lib/utils.js'
import { parseVector } from './lib/vector.js'

// Ignore the function as it is only used only for MySQL and PostgreSQL
/* istanbul ignore next */
async function buildConnection (
  log,
  createConnectionPool,
  connectionString,
  poolSize,
  schema,
  idleTimeoutMilliseconds,
  queueTimeoutMilliseconds,
  acquireLockTimeoutMilliseconds
) {
  const db = await createConnectionPool({
    connectionString,
    bigIntMode: 'string',
    poolSize,
    idleTimeoutMilliseconds,
    queueTimeoutMilliseconds,
    acquireLockTimeoutMilliseconds,
    onQueryStart: (_query, { text, values }) => {
      log.trace(
        {
          query: {
            text,
            values
          }
        },
        'start query'
      )
    },
    onQueryResults: (_query, { text }, results) => {
      log.trace(
        {
          query: {
            text,
            results: results.length
          }
        },
        'end query'
      )
    },
    onQueryError: (_query, { text }, err) => {
      log.error(
        {
          query: {
            text,
            error: err.message
          }
        },
        'query error'
      )
    },
    schema
  })
  return db
}

const defaultAutoTimestampFields = {
  createdAt: 'created_at',
  updatedAt: 'updated_at'
}

function physicalEntityKey (schema, table) {
  return `${schema ?? ''}\0${table}`
}

function hasTable (dbschema, name) {
  for (const { table, schema } of dbschema) {
    if (name === table || (schema && name === `${schema}.${table}`)) {
      return true
    }
  }
  return false
}

function markForeignKeysReferencingPrimaryKeys (entities) {
  const entitiesByTable = new Map()

  for (const entity of Object.values(entities)) {
    entitiesByTable.set(physicalEntityKey(entity.schema, entity.table), entity)
  }

  for (const entity of Object.values(entities)) {
    for (const relation of entity.relations) {
      const foreignSchema = relation.foreign_table_schema ?? entity.schema
      const foreignEntity = entitiesByTable.get(physicalEntityKey(foreignSchema, relation.foreign_table_name))

      if (foreignEntity?.primaryKeys.has(relation.foreign_column_name)) {
        entity.fields[relation.column_name].stringifyOutput = true
      }
    }
  }
}

function describeRelationColumn ({ schema, table, column }) {
  return JSON.stringify({ schema, table, column })
}

function matchesRelationSource ({ schema, table }, source) {
  return (table === undefined || source.table === table) && (schema === undefined || source.schema === schema)
}

// Marks the relations whose source column is listed in `ignoreRelationColumns`.
// A marked relation keeps describing the foreign key (the mapper still reads it
// for projections, output types and the clean up order) and is skipped by the
// API generators, which build no route, link or field to navigate it.
// The mark is set on a copy, because the relation is the constraint row of
// `dbschema` and that object is what a schema lock stores.
function markIgnoredRelationColumns (entities, dbschema, ignoreRelationColumns) {
  if (!Array.isArray(ignoreRelationColumns)) {
    throw new IgnoredRelationColumnInvalidError(inspect(ignoreRelationColumns, { depth: 1, breakLength: Infinity }))
  }
  const list = Object.values(entities)

  for (const selector of ignoreRelationColumns) {
    if (selector === null || typeof selector !== 'object') {
      throw new IgnoredRelationColumnInvalidError(inspect(selector, { depth: 1, breakLength: Infinity }))
    }
    const { schema, table, column, ...unknown } = selector
    // A misspelled "table" would otherwise widen the entry to every table.
    if (
      typeof column !== 'string' ||
      (table !== undefined && typeof table !== 'string') ||
      (schema !== undefined && typeof schema !== 'string') ||
      Object.keys(unknown).length > 0
    ) {
      throw new IgnoredRelationColumnInvalidError(inspect(selector, { depth: 1, breakLength: Infinity }))
    }
    const matches = []

    for (const entity of list) {
      if (!matchesRelationSource(selector, entity)) {
        continue
      }
      for (let i = 0; i < entity.relations.length; i++) {
        if (entity.relations[i].column_name === column) {
          matches.push({ entity, i })
        }
      }
    }

    if (matches.length === 0) {
      // A foreign key of the database that made no relation, because its table
      // or its column is not mapped, has nothing to navigate: the entry is met.
      const inDatabase = dbschema.some(
        wrap =>
          matchesRelationSource(selector, wrap) &&
          wrap.constraints.some(
            constraint => constraint.constraint_type === 'FOREIGN KEY' && constraint.column_name === column
          )
      )
      if (inDatabase) {
        continue
      }
      throw new IgnoredRelationColumnNotFoundError(describeRelationColumn(selector))
    }

    if (table !== undefined && schema === undefined) {
      const schemas = new Set(matches.map(({ entity }) => entity.schema))
      if (schemas.size > 1) {
        throw new IgnoredRelationColumnAmbiguousError(describeRelationColumn(selector), [...schemas].sort().join(', '))
      }
    }

    for (const { entity, i } of matches) {
      entity.relations[i] = { ...entity.relations[i], ignored: true }
    }
  }
}

async function registerPostgreSQLExtensionTypes (db) {
  try {
    await db.registerTypeParser('vector', parseVector)
  } catch {}

  try {
    await db.registerTypeParser('_vector', value => db.parseArray(value, parseVector))
  } catch {}

  // Return DATE columns as 'YYYY-MM-DD' strings: parsing them into local-time
  // JS Dates shifts the value by the process time zone offset, changing the
  // day. 1082 is the PostgreSQL oid for the DATE type.
  try {
    await db.registerTypeParser(1082, value => value)
  } catch {}
}

// Provide a developer friendly error instead of the bare SQLITE_CANTOPEN
// emitted when the database file cannot be opened or created.
async function checkSQLiteFileAccess (path) {
  const file = resolve(path)

  try {
    // SQLite falls back to read-only when the file exists but is not writable,
    // so reading the file is all that is required here.
    await access(file, constants.R_OK)
    return
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new CannotAccessDatabaseFileError(file, 'the file is not readable by the current user')
    }
  }

  // The file does not exist, SQLite will create it: the directory must exist and be writable
  const dir = dirname(file)
  try {
    await access(dir, constants.W_OK | constants.X_OK)
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new CannotAccessDatabaseFileError(file, `the directory "${dir}" does not exist`)
    }
    throw new CannotAccessDatabaseFileError(file, `the directory "${dir}" is not writable by the current user`)
  }
}

export async function createConnectionPool ({
  log,
  connectionString,
  poolSize,
  idleTimeoutMilliseconds,
  queueTimeoutMilliseconds,
  acquireLockTimeoutMilliseconds
}) {
  let db
  let sql

  poolSize = poolSize || 10

  /* istanbul ignore next */
  if (connectionString.indexOf('postgres') === 0) {
    const { default: createConnectionPoolPg } = await import('@databases/pg')
    db = await buildConnection(
      log,
      createConnectionPoolPg,
      connectionString,
      poolSize,
      null,
      idleTimeoutMilliseconds,
      queueTimeoutMilliseconds,
      acquireLockTimeoutMilliseconds
    )
    await registerPostgreSQLExtensionTypes(db)
    sql = createConnectionPoolPg.sql
    db.isPg = true
  } else if (connectionString.indexOf('mysql') === 0) {
    const { default: createConnectionPoolMysql } = await import('@databases/mysql')
    db = await buildConnection(
      log,
      createConnectionPoolMysql,
      connectionString,
      poolSize,
      null,
      idleTimeoutMilliseconds,
      queueTimeoutMilliseconds,
      acquireLockTimeoutMilliseconds
    )
    sql = createConnectionPoolMysql.sql
    const version = (await db.query(sql`SELECT VERSION()`))[0]['VERSION()']
    db.version = version
    db.isMariaDB = version.toLowerCase().indexOf('maria') !== -1
    if (!db.isMariaDB) {
      db.isMySql = true
    }
  } else if (connectionString.indexOf('sqlite') === 0) {
    const { default: sqlite } = await import('@matteo.collina/sqlite-pool')
    const path = connectionString.replace('sqlite://', '')
    if (connectionString !== 'sqlite://:memory:') {
      await checkSQLiteFileAccess(path)
    }
    db = sqlite.default(
      connectionString === 'sqlite://:memory:' ? undefined : path,
      {},
      {
        // TODO make this configurable
        maxSize: 1,
        // TODO make this configurable
        // 10s max time to wait for a connection
        releaseTimeoutMilliseconds: 10000,
        onQuery ({ text, values }) {
          log.trace(
            {
              query: {
                text
              }
            },
            'query'
          )
        }
      }
    )
    sql = sqlite.sql
    db.isSQLite = true
    db.sql = sql
  } else {
    throw new SpecifyProtocolError()
  }

  // These info are necessary for telemetry attributes
  const connectionInfo = await getConnectionInfo(db, connectionString)
  db.connectionInfo = connectionInfo

  return { db, sql }
}

export async function connect ({
  connectionString,
  log,
  onDatabaseLoad,
  poolSize,
  include = {},
  ignore = {},
  ignoreRelationColumns = [],
  autoTimestamp = true,
  hooks = {},
  schema,
  limit = {},
  dbschema,
  cache,
  idleTimeoutMilliseconds,
  queueTimeoutMilliseconds,
  acquireLockTimeoutMilliseconds
}) {
  if (typeof autoTimestamp === 'boolean' && autoTimestamp === true) {
    autoTimestamp = defaultAutoTimestampFields
  }
  // TODO validate config using the schema
  if (!connectionString) {
    throw new ConnectionStringRequiredError()
  }

  let queries
  const { db, sql } = await createConnectionPool({
    log,
    connectionString,
    poolSize,
    queueTimeoutMilliseconds,
    acquireLockTimeoutMilliseconds,
    idleTimeoutMilliseconds
  })

  /* istanbul ignore next */
  if (db.isPg) {
    queries = queriesFactory.pg
  } else if (db.isMySql) {
    queries = queriesFactory.mysql
  } else if (db.isMariaDB) {
    queries = queriesFactory.mariadb
  } else if (db.isSQLite) {
    queries = queriesFactory.sqlite
  }

  // Specify an empty array must be the same of specifying no schema
  /* istanbul ignore next */ // Ignoring because this won't be fully covered by DB not supporting schemas (SQLite)
  const schemaList = areSchemasSupported(db) && schema?.length > 0 ? schema : null
  const useSchema = !!schemaList

  const entities = {}

  try {
    /* istanbul ignore else */
    if (typeof onDatabaseLoad === 'function') {
      await onDatabaseLoad(db, sql)
    }

    if (!dbschema) {
      dbschema = await queries.listTables(db, sql, schemaList)

      // Also introspect database views
      if (queries.listViews) {
        const views = await queries.listViews(db, sql, schemaList)
        dbschema = dbschema.concat(views)
      }

      // TODO make this parallel or a single query
      for (const wrap of dbschema) {
        const { table, schema } = wrap
        const columns = await queries.listColumns(db, sql, table, schema)
        wrap.constraints = await queries.listConstraints(db, sql, table, schema)
        wrap.columns = columns

        // MariaDB reports JSON columns as `longtext`; recover the JSON-ness
        // from the auto-generated json_valid(...) CHECK constraint.
        // Fail open: information_schema.CHECK_CONSTRAINTS (and its TABLE_NAME
        // extension) is only present on MariaDB >= 10.2.1. On older MariaDB,
        // or if permissions are restricted, just skip JSON-column detection
        // instead of breaking introspection entirely.
        if (db.isMariaDB && queries.listJsonColumns) {
          try {
            const jsonColumns = await queries.listJsonColumns(db, sql, table, schema)
            for (const jsonColumn of jsonColumns) {
              const column = columns.find(c => c.column_name === jsonColumn.column_name)
              if (column) {
                column.isJson = true
              }
            }
          } catch {
            // information_schema.CHECK_CONSTRAINTS not available/queryable; ignore.
          }
        }

        // To get enum values in pg
        /* istanbul ignore next */
        if (db.isPg) {
          const enums = await queries.listEnumValues(db, sql, table, schema)
          for (const enumValue of enums) {
            const column = columns.find(column => column.column_name === enumValue.column_name)
            if (!column.enum) {
              column.enum = [enumValue.enumlabel]
            } else {
              column.enum.push(enumValue.enumlabel)
            }
          }
        }
      }
    }

    const schemaTables = dbschema.map(table => table.table)
    if (Object.keys(include).length) {
      for (const includedTable of Object.keys(include)) {
        if (!hasTable(dbschema, includedTable)) {
          const nearestTable = findNearestString(schemaTables, includedTable)
          let warningMessage = `Specified table "${includedTable}" not found.`
          if (nearestTable) {
            warningMessage += ` Did you mean "${nearestTable}"?`
          }
          log.warn(warningMessage)
        }
      }
    }

    for (const ignoredTable of Object.keys(ignore)) {
      if (!hasTable(dbschema, ignoredTable)) {
        const nearestTable = findNearestString(schemaTables, ignoredTable)
        let warningMessage = `Ignored table "${ignoredTable}" not found.`
        if (nearestTable) {
          warningMessage += ` Did you mean "${nearestTable}"?`
        }
        log.warn(warningMessage)
      }
    }

    for (const { table, schema, columns, constraints, isView } of dbschema) {
      // The following line is a safety net when developing this module,
      // it should never happen.
      /* istanbul ignore next */
      if (typeof table !== 'string') {
        throw new TableMustBeAStringError(table)
      }
      const qualifiedTable = schema && `${schema}.${table}`
      if (Object.keys(include).length && !include[table] && !include[qualifiedTable]) {
        continue
      }
      const ignoredTable = ignore[table]
      const ignoredQualifiedTable = qualifiedTable && ignore[qualifiedTable]
      if (ignoredTable === true || ignoredQualifiedTable === true) {
        continue
      }
      const entity = buildEntity(
        db,
        sql,
        log,
        table,
        queries,
        autoTimestamp,
        schema,
        useSchema,
        { ...ignoredTable, ...ignoredQualifiedTable },
        limit,
        schemaList,
        columns,
        constraints,
        isView
      )
      // Check for primary key of all entities (views are allowed without PKs)
      if (entity.primaryKeys.size === 0 && !isView) {
        log.warn({ table }, 'Cannot find any primary keys for table')
        continue
      }

      entities[entity.singularName] = entity

      if (hooks[entity.name]) {
        addEntityHooks(entity.singularName, hooks[entity.name])
      } else if (hooks[entity.singularName]) {
        addEntityHooks(entity.singularName, hooks[entity.singularName])
      }
    }

    markForeignKeysReferencingPrimaryKeys(entities)
    markIgnoredRelationColumns(entities, dbschema, ignoreRelationColumns)

    const res = {
      db,
      sql,
      entities,
      cleanUpAllEntities: buildCleanUp(db, sql, log, entities, queries),
      addEntityHooks,
      dbschema
    }

    if (cache) {
      res.cache = setupCache(res, cache)
    }

    return res
  } catch (err) /* istanbul ignore next */ {
    db.dispose()
    throw err
  }

  function addEntityHooks (entityName, hooks) {
    const entity = entities[entityName]
    if (!entity) {
      throw new CannotFindEntityError(entityName)
    }
    for (const key of Object.keys(hooks)) {
      if (hooks[key] && entity[key]) {
        entity[key] = hooks[key].bind(null, entity[key])
      }
    }
  }
}

async function sqlMapper (app, opts) {
  const mapper = await connect({
    log: app.log,
    ...opts
  })

  app.onClose(() => mapper.db.dispose())
  // TODO this would need to be refactored as other plugins
  // would need to use this same namespace
  if (app.hasDecorator('platformatic')) {
    Object.assign(app.platformatic, mapper)
  } else {
    app.decorate('platformatic', mapper)
  }

  app.decorateRequest('platformaticContext', null)
  app.addHook('onRequest', function (req, reply, done) {
    req.platformaticContext = {
      app: this, // uses the encapsulated fastify instance of the route
      reply
    }
    done()
  })

  // TODO: should we enable db telemetry explicitely with a config?
  if (app.openTelemetry) {
    setupTelemetry(app)
  }
}

async function dropTable (db, sql, table) {
  try {
    if (db.isSQLite) {
      await db.query(sql`DROP TABLE ${sql(table)};`)
    } else {
      await db.query(sql`DROP TABLE ${sql(table)} CASCADE;`)
    }
    return table
  } catch (err) {
    // ignore, it will be dropped on the next round
  }
}

async function dropView (db, sql, view) {
  try {
    if (db.isSQLite) {
      await db.query(sql`DROP VIEW ${sql(view)};`)
    } else {
      await db.query(sql`DROP VIEW ${sql(view)} CASCADE;`)
    }
  } catch {
    // ignore
  }
}

export async function dropAllTables (db, sql, schemas) {
  let queries
  /* istanbul ignore next */
  if (db.isPg) {
    queries = queriesFactory.pg
  } else if (db.isMySql) {
    queries = queriesFactory.mysql
  } else if (db.isMariaDB) {
    queries = queriesFactory.mariadb
  } else if (db.isSQLite) {
    queries = queriesFactory.sqlite
  }

  // Drop views first since they may depend on tables
  if (queries.listViews) {
    const views = (await queries.listViews(db, sql, schemas)).map(v => {
      /* istanbul ignore next */
      if (v.schema) {
        return `${v.schema}.${v.table}`
      }
      return v.table
    })
    for (const view of views) {
      await dropView(db, sql, view)
    }
  }

  const tables = new Set(
    (await queries.listTables(db, sql, schemas)).map(t => {
      /* istanbul ignore next */
      if (t.schema) {
        return `${t.schema}.${t.table}`
      }
      return t.table
    })
  )
  let count = 0

  while (tables.size > 0) {
    if (count++ > 100) {
      throw new Error('too many iterations, unable to clear the db')
    }

    const deletes = []
    for (const table of tables) {
      deletes.push(dropTable(db, sql, table))
    }

    const res = await Promise.all(deletes)
    for (const table of res) {
      if (table) {
        tables.delete(table)
      }
    }
  }
}

export const plugin = fp(sqlMapper)
export default plugin
export * as errors from './lib/errors.js'
export * as utils from './lib/utils.js'
