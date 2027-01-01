import { FastifyPluginAsync, FastifyInstance, FastifyReply } from 'fastify'
import { SQL, SQLQuery } from '@databases/sql'
import { FastifyError } from '@fastify/error'
import type { createCache } from 'async-cache-dedupe'

type cacheOptions = (Parameters<typeof createCache>[0]) | boolean

interface ILogger {
  trace(): any,
  error(): any,
  warn(): any
}

export interface Database {
  /**
   * An option that is true if a Postgres database is used.
   */
  isPg?: boolean,
  /**
   * An option that is true if a MariaDB database is used.
   */
  isMariaDB?: boolean,
  /**
   * An option that is true if a MySQL database is used.
   */
  isMySql?: boolean,
  /**
   * An option that is true if a SQLite database is used.
   */
  isSQLite?: boolean,
  /**
   * Run an SQL Query and get a promise for an array of results. If your query contains multiple statements, only the results of the final statement are returned.
   */
  query(query: SQLQuery): Promise<any[]>,
  /**
   * Dispose the connection. Once this is called, any subsequent queries will fail.
   */
  dispose(): Promise<void>,
  /**
   * Begin new transaction
   */
  tx<T = any>(fn: (tx: Database) => Promise<T>, options?: any): Promise<T>
}

export interface DBEntityField {
  /**
   * Field type in the database.
   */
  sqlType: string,
  /**
   * Camel cased field name.
   */
  camelcase: string,
  /**
   * An option that is true if field is a primary key.
   */
  primaryKey?: boolean,
  /**
   * An option that is true if field is a foreignKey key.
   */
  foreignKey?: boolean,
  /**
   * An option that is true if a foreign key field is stringified in mapper output
   * because it references a primary key.
   */
  stringifyOutput?: boolean,
  /**
   * An option that is true if field is nullable.
   */
  isNullable: boolean,
  /**
   * An option that is true if the column has a database default value.
   */
  hasDefault: boolean,
  /**
   * An option that is true if auto timestamp enabled for this field.
   */
  autoTimestamp?: boolean
}

export type WhereClause = {
  or?: WhereCondition[];
} | {
  [columnName: string]: WhereCondition[string];
}

export interface WhereCondition {
  [columnName: string]: {
    /**
     * Equal to value.
     */
    eq?: string | number | boolean | null,
    /**
     * Not equal to value.
     */
    neq?: string | number | boolean | null,
    /**
     * Greater than value.
     */
    gt?: any,
    /**
     * Greater than or equal to value.
     */
    gte?: any,
    /**
     * Less than value.
     */
    lt?: any,
    /**
     * Less than or equal to value.
     */
    lte?: any,
    /**
     * In values.
     */
    in?: any[],
    /**
     * Not in values.
     */
    nin?: any[]
    /**
     * Like value.
     */
    like?: string
    /**
     * Like ignore-case value.
     */
    ilike?: string,
    /**
     * All subquery
     */
    all?: string,
    /**
     * Any subquery
     */
    any?: string
    /**
     * Contains values
     */
    contains?: any[],
    /**
     * Contained by values
     */
    contained?: any[],
    /**
     * Overlaps with values
     */
    overlaps?: any[],
    /**
     * IS NULL (true) or IS NOT NULL (false)
     */
    isNull?: boolean
  }
}

export type Cursor = {
  [columnName: string]: string | number | boolean | null,
}

interface Find<EntityFields> {
  (options?: {
    /**
     * SQL where condition.
     */
    where?: WhereClause,
    /**
     * List of fields to be returned for each object
     */
    fields?: string[],
    /**
     * Entity fields to order by.
     */
    orderBy?: Array<{ field: string, direction: 'asc' | 'desc' }>,
    /**
     * Number of entities to select.
     */
    limit?: number,
    /**
     * Number of entities to skip.
     */
    offset?: number,
    /**
     * If false pagination is disabled.
     * @default true
     */
    paginate?: boolean,
    /**
     * Cursor to paginate the results.
     */
    cursor?: Cursor,
    /**
      * If set to false, the previous page will be fetched in cursor pagination.
     * @default true
     */
    nextPage?: boolean,
    /**
     * If present, the entity participates in transaction
     */
    tx?: Database
    /**
     * Passing this to all sql-mapper functions allow to apply
     * authorization rules to the database queries (amongst other things).
     */
    ctx?: PlatformaticContext
  }): Promise<Partial<EntityFields>[]>
}

interface Count {
  (options?: {
    /**
     * SQL where condition.
     */
    where?: WhereClause,
    /**
     * If present, the entity participates in transaction
     */
    tx?: Database,
    /**
     * Passing this to all sql-mapper functions allow to apply
     * authorization rules to the database queries (amongst other things).
     */
    ctx?: PlatformaticContext
  }): Promise<number>
}

interface Insert<EntityFields> {
  (options: {
    /**
     * Entity to insert.
     */
    input: EntityFields,
    /**
     * List of fields to be returned for the object.
     */
    fields?: string[],
    /**
     * If present, the entity participates in transaction.
     */
    tx?: Database,
    /**
     * Passing this to all sql-mapper functions allows authorization rules
     * and other hooks to be applied to database queries.
     */
    ctx?: PlatformaticContext
  }): Promise<Partial<EntityFields>>
}

interface InsertMany<EntityFields> {
  (options: {
    /**
     * Entities to insert.
     */
    inputs: EntityFields[],
    /**
     * List of fields to be returned for each object.
     */
    fields?: string[],
    /**
     * If present, the entities participate in transaction.
     */
    tx?: Database,
    /**
     * Passing this to all sql-mapper functions allows authorization rules
     * and other hooks to be applied to database queries.
     */
    ctx?: PlatformaticContext
  }): Promise<Partial<EntityFields>[]>
}

interface Update<EntityFields> {
  (options: {
    /**
     * Entity fields to update. All primary keys must be present.
     */
    input: Partial<EntityFields>,
    /**
     * List of fields to be returned for the object.
     */
    fields?: string[],
    /**
     * If present, the entity participates in transaction.
     */
    tx?: Database,
    /**
     * Passing this to all sql-mapper functions allows authorization rules
     * and other hooks to be applied to database queries.
     */
    ctx?: PlatformaticContext
  }): Promise<Partial<EntityFields> | null>
}

interface Upsert<EntityFields> {
  (options: {
    /**
     * Entity to insert or update.
     */
    input: EntityFields,
    /**
     * List of fields to be returned for the object.
     */
    fields?: string[],
    /**
     * If present, the entity participates in transaction.
     */
    tx?: Database,
    /**
     * Passing this to all sql-mapper functions allows authorization rules
     * and other hooks to be applied to database queries.
     */
    ctx?: PlatformaticContext
  }): Promise<Partial<EntityFields>>
}

interface Delete<EntityFields> {
  (options?: {
    /**
     * SQL where condition.
     */
    where?: WhereClause,
    /**
     * List of fields to be returned for each object
     */
    fields?: string[],
    /**
     * If present, the entity participates in transaction
     */
    tx?: Database,
    /**
     * Passing this to all sql-mapper functions allow to apply
     * authorization rules to the database queries (amongst other things).
     */
    ctx?: PlatformaticContext
  }): Promise<Partial<EntityFields>[]>,
}

interface UpdateMany<EntityFields> {
  (options: {
    /**
     * SQL where condition.
     */
    where?: WhereClause,
    /**
     * Entity fields to update.
     */
    input: Partial<EntityFields>,
    /**
     * List of fields to be returned for each object
     */
    fields?: string[],
    /**
     * If present, the entity participates in transaction
     */
    tx?: Database,
    /**
     * Passing this to all sql-mapper functions allow to apply
     * authorization rules to the database queries (amongst other things).
     */
    ctx?: PlatformaticContext
  }): Promise<Partial<EntityFields>[]>
}

export interface Entity<EntityFields = any> {
  /**
   * The origin name of the database entity.
   */
  name: string,
  /**
   * The name of the database object in the singular.
   */
  singularName: string,
  /**
   * The plural name of the database entity.
   */
  pluralName: string,
  /**
   * The primary key of the database entity.
   */
  primaryKey: string,
  /**
   * Primary keys of the database entity.
   */
  primaryKeys: Set<string>,
  /**
   * The table of the database entity.
   */
  table: string,
  /**
   * Fields of the database entity.
   */
  fields: { [columnName: string]: DBEntityField },
  /**
   * Camel cased fields of the database entity.
   */
  camelCasedFields: { [columnName: string]: DBEntityField },
  /**
   * Relations with other database entities, one for each column of a foreign key.
   * A relation listed in `ignoreRelationColumns` carries `ignored: true`.
   */
  relations: any[],
  /**
   * Converts entities fields names to database column names.
   */
  fixInput(input: { [columnName: string]: any }): { [columnName: string]: any },
  /**
   * Converts database column names to entities fields names.
   */
  fixOutput(input: { [columnName: string]: any }): { [columnName: string]: any },
  /**
   * Selects matching entities from the database.
   */
  find: Find<EntityFields>,
  /**
   * Inserts an entity into the database.
   */
  insert: Insert<EntityFields>,
  /**
   * Inserts multiple entities into the database.
   */
  insertMany: InsertMany<EntityFields>,
  /**
   * Updates an entity by its primary keys.
   */
  update: Update<EntityFields>,
  /**
   * Updates one or more entity rows in the database.
   */
  updateMany: UpdateMany<EntityFields>,
  /**
   * Inserts or updates an entity.
   */
  upsert: Upsert<EntityFields>,
  /**
   * Inserts or updates an entity.
   * @deprecated Use `upsert` instead.
   */
  save: Upsert<EntityFields>,
  /**
   * Deletes entities from the database.
   */
  delete: Delete<EntityFields>,
  /**
   * Count the entities considering the where condition.
   */
  count: Count,
}

type EntityHook<T extends (...args: any) => any> = (original: T, ...options: Parameters<T>) => ReturnType<T>

export interface EntityHooks<EntityFields = any> {
  find?: EntityHook<Find<EntityFields>>,
  insert?: EntityHook<Insert<EntityFields>>,
  insertMany?: EntityHook<InsertMany<EntityFields>>,
  update?: EntityHook<Update<EntityFields>>,
  updateMany?: EntityHook<UpdateMany<EntityFields>>,
  upsert?: EntityHook<Upsert<EntityFields>>,
  /** @deprecated Use the `upsert` hook instead. */
  save?: EntityHook<Upsert<EntityFields>>,
  delete?: EntityHook<Delete<EntityFields>>,
  count?: EntityHook<Count>
}

interface BasePoolOptions {
  /**
   * Database connection string.
   */
  connectionString: string,

  /**
   * The maximum number of connections to create at once. Default is 10.
   * @default 10
   */
  poolSize?: number

  /**
   * Max milliseconds a client can go unused before it is removed from the pool and destroyed
   * Default is 30_000ms
   * @default 30000
   */
  idleTimeoutMilliseconds?: number

  /**
   * Number of milliseconds to wait for a connection from the connection pool before throwing a timeout error
   * Default is 60_000ms
   * @default 60000
   */
  queueTimeoutMilliseconds?: number

  /**
   * Number of milliseconds to wait for a lock on a connection/transaction.
   * Default is 60_000ms
   * @default 60000
   */
  acquireLockTimeoutMilliseconds?: number
}

export interface CreateConnectionPoolOptions extends BasePoolOptions {
  /**
   * A logger object (like [Pino](https://getpino.io))
   */
  log: ILogger
}

export function createConnectionPool (options: CreateConnectionPoolOptions): Promise<{ db: Database, sql: SQL }>

export interface SQLMapperPluginOptions extends BasePoolOptions {
  /**
   * A logger object (like [Pino](https://getpino.io))
   */
  log?: ILogger,

  /**
   * Set to true to enable auto timestamping for updated_at and inserted_at fields.
   */
  autoTimestamp?: boolean,
  /**
   * Database table to ignore when mapping to entities.
   */
  ignore?: {
    [tableName: string]: {
      [columnName: string]: boolean
    } | boolean
  },
  /**
   * Foreign key columns that the generated REST and GraphQL APIs do not navigate.
   * The relation stays in `entity.relations`, marked with `ignored: true`.
   * Without `table` an entry applies to that column in every table.
   */
  ignoreRelationColumns?: Array<{
    column: string,
    table?: string,
    schema?: string
  }>,
  /**
   * For each entity name (like `Page`) you can customize any of the entity API function. Your custom function will receive the original function as first parameter, and then all the other parameters passed to it.
   */
  hooks?: {
    [entityName: string]: EntityHooks
  },
  /**
   * An async function that is called after the connection is established.
   */
  onDatabaseLoad?(db: Database, sql: SQL): any,
  /**
   * Query caching Configuration
   * @default false
   */
  cache?: cacheOptions
}

export interface Entities {
  [entityName: string]: Entity
}

export interface SQLMapperPluginInterface<T extends Entities> {
  /**
   * A Database abstraction layer from [@Databases](https://www.atdatabases.org/)
   */
  db: Database,
  /**
   * The SQL builder from [@Databases](https://www.atdatabases.org/)
   */
  sql: SQL,
  /**
   * An object containing a key for each table found in the schema, with basic CRUD operations. See [entity.md](./entity.md) for details.
   */
  entities: T,
  /**
   * Adds hooks to the entity.
   */
  addEntityHooks<EntityFields>(entityName: string, hooks: EntityHooks<EntityFields>): any

  /**
   * Clean up all the data in all entities
   */
  cleanUpAllEntities(): Promise<void>
}

export interface PlatformaticContext {
  app: FastifyInstance,
  reply: FastifyReply
}

declare module 'fastify' {
  interface FastifyRequest {
    platformaticContext: PlatformaticContext
  }
}

/**
 * Connects to the database and maps the tables to entities.
 */
export function connect<T extends Entities> (options: SQLMapperPluginOptions): Promise<SQLMapperPluginInterface<T>>
/**
 * Fastify plugin that connects to the database and maps the tables to entities.
 */
export const plugin: FastifyPluginAsync<SQLMapperPluginOptions>
export default plugin

/**
 * An object that contains utility functions.
 */
export namespace utils {
  export function toSingular (str: string): string
}

/**
 * All the errors thrown by the plugin.
 */
export namespace errors {
  export const CannotFindEntityError: (entityName: string) => FastifyError
  export const SpecifyProtocolError: () => FastifyError
  export const ConnectionStringRequiredError: () => FastifyError
  export const TableMustBeAStringError: (table: any) => FastifyError
  export const IgnoredRelationColumnNotFoundError: (entry: string) => FastifyError
  export const IgnoredRelationColumnInvalidError: (entry: string) => FastifyError
  export const IgnoredRelationColumnAmbiguousError: (entry: string, schemas: string) => FastifyError
  export const UnknownFieldError: (key: string) => FastifyError
  export const InputNotProvidedError: () => FastifyError
  export const UnsupportedWhereClauseError: (where: string) => FastifyError
  export const UnsupportedOrderByDirectionError: (direction: string) => FastifyError
  export const UnsupportedOperatorForArrayFieldError: () => FastifyError
  export const UnsupportedOperatorForNonArrayFieldError: () => FastifyError
  export const ParamNotAllowedError: (offset: string) => FastifyError
  export const InvalidPrimaryKeyTypeError: (pkType: string, validTypes: string) => FastifyError
  export const ParamLimitNotAllowedError: (limit: string, max: string) => FastifyError
  export const ParamLimitMustBeNotNegativeError: (limit: string) => FastifyError
  export const MissingValueForPrimaryKeyError: (key: string) => FastifyError
  export const SQLiteOnlySupportsAutoIncrementOnOneColumnError: () => FastifyError
}
