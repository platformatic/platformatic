import Swagger from '@fastify/swagger'
import { deepmerge, findNearestString } from '@platformatic/foundation'
import { getRuntimeBasePath } from '@platformatic/globals'
import { mapSQLEntityToJSONSchema } from '@platformatic/sql-json-schema-mapper'
import fp from 'fastify-plugin'
import { entityPlugin } from './lib/entity-to-routes.js'
import { manyToMany } from './lib/many-to-many.js'
import { getSchemaOverrideFromOpenApiPathItem } from './lib/utils.js'

async function setupOpenAPI (app, opts) {
  const prefix = opts.prefix || ''
  const openapiConfig = deepmerge(
    {
      exposeRoute: true,
      info: {
        title: 'Platformatic DB',
        description: 'Exposing a SQL database as REST',
        version: '1.0.0'
      },
      servers: [{ url: getRuntimeBasePath({ throwOnMissing: false }) ?? '/' }]
    },
    opts
  )
  app.log.trace({ openapi: openapiConfig })
  await app.register(Swagger, {
    exposeRoute: openapiConfig.exposeRoute,
    openapi: {
      ...openapiConfig
    },
    refResolver: {
      buildLocalReference (json, baseUri, fragment, i) {
        // TODO figure out if we need def-${i}
        /* istanbul ignore next */
        return json.$id || `def-${i}`
      }
    }
  })

  const ignore = opts.ignore || []
  const include = opts.include || []
  const ignoreRoutes = opts.ignoreRoutes || []
  const ignoreAllReverseRoutes = opts.ignoreAllReverseRoutes || false
  const countIgnoredRelations = opts.countIgnoredRelations ?? true
  const paths = opts.paths || {}

  const routePrefix = opts.swaggerPrefix || '/documentation'

  app.get(`${routePrefix}/json`, { schema: { hide: true }, logLevel: 'warn' }, async () => app.swagger())
  app.get(`${routePrefix}/yaml`, { schema: { hide: true }, logLevel: 'warn' }, async () => app.swagger({ yaml: true }))

  // Imported inside the guard on purpose: not loading the UI is what this option buys.
  if (opts.ui !== false) {
    const { default: scalarTheme } = await import('@platformatic/scalar-theme')
    const { default: scalarApiReference } = await import('@scalar/fastify-api-reference')

    app.register(scalarApiReference, {
      ...opts,
      logLevel: 'warn',
      prefix: undefined,
      routePrefix,
      configuration: {
        customCss: scalarTheme.theme
      }
    })
  }

  app.addHook('onRoute', routeOptions => {
    if (paths[routeOptions.url]) {
      routeOptions.schema = {
        ...routeOptions.schema,
        ...getSchemaOverrideFromOpenApiPathItem(paths[routeOptions.url], routeOptions.method)
      }
    }
  })

  for (const entity of Object.values(app.platformatic.entities)) {
    if (Object.keys(include).length) {
      if (!Object.hasOwn(include, entity.singularName)) {
        ignore[entity.singularName] = true
      }
    }
    const entitySchema = mapSQLEntityToJSONSchema(entity, ignore[entity.singularName], true, { output: true })
    // TODO remove reverseRelationships from the entity
    /* istanbul ignore next */
    entity.reverseRelationships = entity.reverseRelationships || []

    app.addSchema(entitySchema)

    const inputEntity = mapSQLEntityToJSONSchema(entity, ignore[entity.singularName], false)
    inputEntity.$id = `${entitySchema.$id}Input`
    inputEntity.title = `${entitySchema.title}Input`

    if (opts.allowPrimaryKeysInInput === false) {
      for (const key of entity.primaryKeys) {
        const camelCased = entity.fields[key].camelcase
        // Produces "body/{KEY} must not be valid"
        inputEntity.properties[camelCased] = { not: {} }
      }
    }
    app.addSchema(inputEntity)

    for (const relation of Object.values(entity.relations)) {
      const targetEntityName = relation.foreignEntityName
      const targetEntity = app.platformatic.entities[targetEntityName]
      // An ignored relation is not navigated: its table can be left out of the mapping.
      if (relation.ignored && !targetEntity) {
        continue
      }
      const reverseRelationship = {
        sourceEntity: relation.entityName,
        relation
      }
      /* istanbul ignore next */
      targetEntity.reverseRelationships = targetEntity.reverseRelationships || []
      targetEntity.reverseRelationships.push(reverseRelationship)
    }
  }

  const entitiesNames = Object.values(app.platformatic.entities).map(entity => entity.singularName)

  for (const ignoredEntity of Object.keys(ignore)) {
    if (!entitiesNames.includes(ignoredEntity)) {
      const nearestEntity = findNearestString(entitiesNames, ignoredEntity)
      let warningMessage = `Ignored openapi entity "${ignoredEntity}" not found.`
      if (nearestEntity) {
        warningMessage += ` Did you mean "${nearestEntity}"?`
      }
      app.log.warn(warningMessage)
    }
  }

  for (const includedEntity of Object.keys(include)) {
    if (!entitiesNames.includes(includedEntity)) {
      const nearestEntity = findNearestString(entitiesNames, includedEntity)
      let warningMessage = `Specified openapi entity "${includedEntity}" not found.`
      if (nearestEntity) {
        warningMessage += ` Did you mean "${nearestEntity}"?`
      }
      app.log.warn(warningMessage)
    }
  }

  for (const entity of Object.values(app.platformatic.entities)) {
    if (ignore[entity.singularName] === true) {
      continue
    }
    const localPrefix = `${prefix}/${entity.pluralName}`

    if (entity.isView) {
      // Views are read-only: only register GET list route
      app.register(entityPlugin, {
        entity,
        prefix: localPrefix,
        ignore: ignore[entity.singularName] || {},
        ignoreRoutes,
        ignoreAllReverseRoutes: true,
        countIgnoredRelations
      })
    } else if (entity.primaryKeys.size === 1) {
      // TODO support ignore
      app.register(entityPlugin, {
        entity,
        prefix: localPrefix,
        ignore: ignore[entity.singularName] || {},
        ignoreRoutes,
        ignoreAllReverseRoutes,
        countIgnoredRelations
      })
    } else {
      app.register(manyToMany, {
        entity,
        prefix: localPrefix,
        ignore: ignore[entity.singularName] || {},
        ignoreRoutes,
        ignoreAllReverseRoutes
      })
    }
  }
}

export default fp(setupOpenAPI)
export * as errors from './lib/errors.js'
