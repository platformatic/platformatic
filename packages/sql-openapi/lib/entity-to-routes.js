import { findNearestString } from '@platformatic/foundation'
import { mapSQLTypeToOpenAPIType } from '@platformatic/sql-json-schema-mapper'
import camelcase from 'camelcase'
import {
  UnableToCreateTheRouteForThePKColRelationshipError,
  UnableToCreateTheRouteForTheReverseRelationshipError
} from './errors.js'
import { capitalize, generateArgs, getFieldsForEntity, rootEntityRoutes } from './shared.js'

function getEntityLinksForEntity (app, entity) {
  const entityLinks = {}
  for (const relation of entity.relations) {
    if (relation.ignored) {
      continue
    }
    const ownField = camelcase(relation.column_name)
    const relatedEntity = app.platformatic.entities[relation.foreignEntityName]
    const relatedEntityPrimaryKeyCamelcase = camelcase(relatedEntity.primaryKeys.values().next().value)
    const relatedEntityPrimaryKeyCamelcaseCapitalized = capitalize(relatedEntityPrimaryKeyCamelcase)
    const getEntityById = `Get${relatedEntity.name}By${relatedEntityPrimaryKeyCamelcaseCapitalized}`
    entityLinks[getEntityById] = {
      operationId: `get${relatedEntity.name}By${relatedEntityPrimaryKeyCamelcaseCapitalized}`,
      parameters: {
        [relatedEntityPrimaryKeyCamelcase]: `$response.body#/${ownField}`
      }
    }
  }

  for (const relationship of entity.reverseRelationships) {
    const relation = relationship.relation
    if (relation.ignored) {
      continue
    }
    const theirField = camelcase(relation.column_name)
    const ownField = camelcase(relation.foreign_column_name)
    const relatedEntity = app.platformatic.entities[relation.entityName]
    if (relatedEntity.primaryKeys.size !== 1) {
      continue
    }
    const getEntities = `Get${capitalize(relatedEntity.pluralName)}`
    entityLinks[getEntities] = {
      operationId: `get${capitalize(relatedEntity.pluralName)}`,
      parameters: {
        [`where.${theirField}.eq`]: `$response.body#/${ownField}`
      }
    }
  }
  return entityLinks
}

// The path name of every reverse route of the entity, ignored relations
// included: an ignored relation gets no route but keeps its name, so that the
// numbers given to repeated names stay the same.
function reverseRoutePathNames (app, entity) {
  const names = new Map()
  const taken = new Map()
  let idx = 1
  for (const reverseRelationship of entity.reverseRelationships) {
    const targetEntity = app.platformatic.entities[reverseRelationship.relation.entityName]
    // Only disambiguate the route name when the target entity has more than
    // one relation pointing to this entity, not just any relation
    const relationsToThisEntity = targetEntity.relations.filter(
      relation => relation.foreignEntityName === entity.singularName
    )
    let name =
      relationsToThisEntity.length > 1
        ? camelcase([reverseRelationship.sourceEntity, camelcase(reverseRelationship.relation.column_name)])
        : targetEntity.pluralName
    if (taken.get(name)) {
      idx++
      name += idx
    } else {
      taken.set(name, true)
    }
    names.set(reverseRelationship, name)
  }
  return names
}

// With countIgnoredRelations false, the reverse route of a table that holds
// more than one relation to this entity, and keeps exactly one once the
// ignored ones are left out, takes the name of the table: the name the route
// of a single foreign key gets. Every other route keeps its name. A renamed
// route takes no number: when its path is already taken, the router refuses
// it, as it refuses any two routes on one path.
function plainReverseRoutePathNames (app, entity, defaultNames) {
  const names = new Map(defaultNames)
  for (const reverseRelationship of entity.reverseRelationships) {
    const targetEntity = app.platformatic.entities[reverseRelationship.relation.entityName]
    const relationsToThisEntity = targetEntity.relations.filter(
      relation => relation.foreignEntityName === entity.singularName
    )
    const navigated = relationsToThisEntity.filter(relation => !relation.ignored)
    if (relationsToThisEntity.length > 1 && navigated.length === 1) {
      names.set(reverseRelationship, targetEntity.pluralName)
    }
  }
  return names
}

export async function entityPlugin (app, opts) {
  const entity = opts.entity
  const ignore = opts.ignore
  const ignoreRoutes = opts.ignoreRoutes
  const ignoreAllReverseRoutes = opts.ignoreAllReverseRoutes || false
  const countIgnoredRelations = opts.countIgnoredRelations

  const entitySchema = {
    $ref: entity.name + '#'
  }

  const entitySchemaInput = {
    $ref: entity.name + 'Input#'
  }

  const entityFieldsNames = Object.values(entity.fields).map(field => field.camelcase)

  for (const ignoredField of Object.keys(ignore)) {
    if (!entityFieldsNames.includes(ignoredField)) {
      const nearestField = findNearestString(entityFieldsNames, ignoredField)
      app.log.warn(
        `Ignored openapi field "${ignoredField}" not found in entity "${entity.singularName}".` +
          ` Did you mean "${nearestField}"?`
      )
    }
  }

  const { whereArgs, orderByArgs } = generateArgs(entity, ignore)

  // Views without primary keys only get a list route
  if (entity.isView && entity.primaryKeys.size === 0) {
    app.addHook('preValidation', async req => {
      if (typeof req.query.fields === 'string') {
        req.query.fields = req.query.fields.split(',')
      }
    })

    const fields = getFieldsForEntity(entity, ignore)
    rootEntityRoutes(
      app,
      entity,
      whereArgs,
      orderByArgs,
      {},
      entitySchema,
      fields,
      entitySchemaInput,
      ignoreRoutes
    )
    return
  }

  const primaryKey = entity.primaryKeys.values().next().value
  const primaryKeyParams = getPrimaryKeyParams(entity, ignore)
  const primaryKeyCamelcase = camelcase(primaryKey)
  const entityLinks = getEntityLinksForEntity(app, entity)

  app.addHook('preValidation', async req => {
    if (typeof req.query.fields === 'string') {
      req.query.fields = req.query.fields.split(',')
    }
  })

  const fields = getFieldsForEntity(entity, ignore)

  rootEntityRoutes(
    app,
    entity,
    whereArgs,
    orderByArgs,
    entityLinks,
    entitySchema,
    fields,
    entitySchemaInput,
    ignoreRoutes
  )

  const openapiPath = `${app.prefix}/{${primaryKeyCamelcase}}`
  const ignoredGETRoute = ignoreRoutes.find(ignoreRoute => {
    return ignoreRoute.path === openapiPath && ignoreRoute.method === 'GET'
  })

  if (!ignoredGETRoute) {
    app.get(
      `/:${primaryKeyCamelcase}`,
      {
        schema: {
          operationId: `get${entity.name}By${capitalize(primaryKeyCamelcase)}`,
          summary: `Get ${entity.name} by ${primaryKeyCamelcase}.`,
          description: `Fetch ${entity.name} using its ${primaryKeyCamelcase} from the database.`,
          params: primaryKeyParams,
          tags: [entity.table],
          querystring: {
            type: 'object',
            properties: {
              fields
            }
          },
          response: {
            200: entitySchema
          }
        },
        links: {
          200: entityLinks
        }
      },
      async function (request, reply) {
        const ctx = { app: this, reply }
        const res = await entity.find({
          ctx,
          where: {
            [primaryKeyCamelcase]: {
              eq: request.params[primaryKeyCamelcase]
            }
          },
          fields: request.query.fields
        })
        if (res.length === 0) {
          return reply.callNotFound()
        }
        return res[0]
      }
    )
  }

  const defaultNames = reverseRoutePathNames(app, entity)
  const reverseNames = countIgnoredRelations ? defaultNames : plainReverseRoutePathNames(app, entity, defaultNames)
  // For every reverse relationship we create: entity/:entity_Id/target_entity
  for (const reverseRelationship of entity.reverseRelationships) {
    // An ignored relation gets no route. Its name was given above, so that
    // every other route keeps the name it has without it.
    if (reverseRelationship.relation.ignored) {
      continue
    }

    const targetEntityName = reverseRelationship.relation.entityName
    const targetEntity = app.platformatic.entities[targetEntityName]
    const targetForeignKeyCamelcase = camelcase(reverseRelationship.relation.column_name)
    const targetEntitySchema = {
      $ref: targetEntity.name + '#'
    }
    const entityLinks = getEntityLinksForEntity(app, targetEntity)
    // e.g. getQuotesForMovie
    const operationId = `get${capitalize(targetEntity.pluralName)}For${capitalize(entity.singularName)}`

    const routePathName = reverseNames.get(reverseRelationship)

    const reverseOpenapiPath = `${app.prefix}/{${camelcase(primaryKey)}}/${routePathName}`
    // A route renamed by countIgnoredRelations is still hidden by an entry
    // written for the path it has by default.
    const defaultOpenapiPath = `${app.prefix}/{${camelcase(primaryKey)}}/${defaultNames.get(reverseRelationship)}`
    const ignoredReversedGETRoute = ignoreRoutes.find(ignoreRoute => {
      return (
        (ignoreRoute.path === reverseOpenapiPath || ignoreRoute.path === defaultOpenapiPath) &&
        ignoreRoute.method === 'GET'
      )
    })

    if (!ignoredReversedGETRoute && !ignoreAllReverseRoutes) {
      try {
        app.get(
          `/:${camelcase(primaryKey)}/${routePathName}`,
          {
            schema: {
              operationId,
              summary: `Get ${targetEntity.pluralName} for ${entity.singularName}.`,
              description: `Fetch all the ${targetEntity.pluralName} for ${entity.singularName} from the database.`,
              params: getPrimaryKeyParams(entity, ignore),
              tags: [entity.table],
              querystring: {
                type: 'object',
                properties: {
                  limit: {
                    type: 'integer',
                    description:
                      'Limit will be applied by default if not passed. If the provided value exceeds the maximum allowed value a validation error will be thrown'
                  },
                  offset: { type: 'integer' },
                  fields: getFieldsForEntity(targetEntity, ignore),
                  totalCount: { type: 'boolean', default: false }
                }
              },
              response: {
                200: {
                  type: 'array',
                  items: targetEntitySchema
                }
              }
            },
            links: {
              200: entityLinks
            }
          },
          async function (request, reply) {
            const { limit, offset, fields } = request.query
            const ctx = { app: this, reply }
            // IF we want to have HTTP/404 in case the entity does not exist
            // we need to do 2 queries. One to check if the entity exists. the other to get the related entities
            // Improvement: this could be also done with a single query with a join,

            // check that the entity exists
            const resEntity = await entity.count({
              ctx,
              where: {
                [primaryKeyCamelcase]: {
                  eq: request.params[primaryKeyCamelcase]
                }
              }
            })
            if (resEntity === 0) {
              return reply.callNotFound()
            }

            const where = {
              [targetForeignKeyCamelcase]: {
                eq: request.params[primaryKeyCamelcase]
              }
            }

            // get the related entities
            const res = await targetEntity.find({
              ctx,
              where,
              fields,
              limit,
              offset
            })

            // X-Total-Count header
            if (request.query.totalCount) {
              let totalCount
              if (((offset ?? 0) === 0 || res.length > 0) && limit !== undefined && res.length < limit) {
                totalCount = (offset ?? 0) + res.length
              } else {
                totalCount = await targetEntity.count({ where, ctx })
              }
              reply.header('X-Total-Count', totalCount)
            }

            if (res.length === 0) {
              // This is a query on a FK, so
              return []
            }
            return res
          }
        )
      } catch (error) /* istanbul ignore next */ {
        app.log.error(error)
        app.log.info({ routePathName, targetEntityName, targetEntitySchema, operationId })
        throw new UnableToCreateTheRouteForTheReverseRelationshipError()
      }
    }
  }

  const mapRoutePathNamesRelations = new Map()
  let idxRoutePathNamesRelations = 1
  // For every relationship we create: entity/:entity_Id/target_entity
  for (const relation of entity.relations) {
    const targetEntityName = relation.foreignEntityName
    const targetEntity = app.platformatic.entities[targetEntityName]
    // In this case, we navigate the relationship so we MUST use the column_name otherwise we will fail in case of recursive relationships
    // (or multiple relationships between the same entities). We might want to specify this in documentation, because can be confusing
    let targetRelation = relation.column_name.replace(/_id$/, '')
    if (mapRoutePathNamesRelations.get(targetRelation)) {
      idxRoutePathNamesRelations++
      targetRelation += idxRoutePathNamesRelations
    } else {
      mapRoutePathNamesRelations.set(targetRelation, true)
    }

    // As above: skipped after the names were given, and before the referenced
    // entity and column are used.
    if (relation.ignored) {
      continue
    }
    const targetForeignKeyCamelcase = camelcase(relation.foreign_column_name)
    const targetColumnCamelcase = camelcase(relation.column_name)

    const targetEntitySchema = {
      $ref: targetEntity.name + '#'
    }
    const entityLinks = getEntityLinksForEntity(app, targetEntity)
    // e.g. getMovieForQuote
    const operationId = `get${capitalize(targetEntity.singularName)}For${capitalize(entity.singularName)}`
    // We need to get the relation name from the PK column:

    const targetOpenapiPath = `${app.prefix}/{${camelcase(primaryKey)}}/${targetRelation}`
    const ignoredReversedGETRoute = ignoreRoutes.find(ignoreRoute => {
      return ignoreRoute.path === targetOpenapiPath && ignoreRoute.method === 'GET'
    })

    if (!ignoredReversedGETRoute && !ignoreAllReverseRoutes) {
      try {
        app.get(
          `/:${camelcase(primaryKey)}/${targetRelation}`,
          {
            schema: {
              operationId,
              summary: `Get ${targetEntity.singularName} for ${entity.singularName}.`,
              description: `Fetch the ${targetEntity.singularName} for ${entity.singularName} from the database.`,
              params: getPrimaryKeyParams(entity, ignore),
              tags: [entity.table],
              querystring: {
                type: 'object',
                properties: {
                  fields: getFieldsForEntity(targetEntity, ignore)
                }
              },
              response: {
                200: targetEntitySchema
              }
            },
            links: {
              200: entityLinks
            }
          },
          async function (request, reply) {
            const ctx = { app: this, reply }
            // check that the entity exists
            const resEntity = (
              await entity.find({
                ctx,
                where: {
                  [primaryKeyCamelcase]: {
                    eq: request.params[primaryKeyCamelcase]
                  }
                }
              })
            )[0]

            if (!resEntity) {
              return reply.callNotFound()
            }

            // get the related entity
            const res = await targetEntity.find({
              ctx,
              where: {
                [targetForeignKeyCamelcase]: {
                  eq: resEntity[targetColumnCamelcase]
                }
              },
              fields: request.query.fields
            })

            if (res.length === 0) {
              return reply.callNotFound()
            }
            return res[0]
          }
        )
      } catch (error) /* istanbul ignore next */ {
        app.log.error(error)
        app.log.info({ primaryKey, targetRelation, targetEntitySchema, targetEntityName, targetEntity, operationId })
        throw new UnableToCreateTheRouteForThePKColRelationshipError()
      }
    }
  }

  const ignoredPUTRoute = ignoreRoutes.find(ignoreRoute => {
    return ignoreRoute.path === openapiPath && ignoreRoute.method === 'PUT'
  })
  if (!ignoredPUTRoute && !entity.isView) {
    app.route({
      url: `/:${primaryKeyCamelcase}`,
      method: 'PUT',
      schema: {
        operationId: 'update' + capitalize(entity.singularName),
        summary: `Update ${entity.singularName}.`,
        description: `Update ${entity.singularName} in the database.`,
        body: entitySchemaInput,
        params: primaryKeyParams,
        tags: [entity.table],
        querystring: {
          type: 'object',
          properties: {
            fields
          }
        },
        response: {
          200: entitySchema
        }
      },
      links: {
        200: entityLinks
      },
      async handler (request, reply) {
        const id = request.params[primaryKeyCamelcase]
        const ctx = { app: this, reply }
        const res = await entity.save({
          ctx,
          input: {
            ...request.body,
            [primaryKeyCamelcase]: id
          },
          where: {
            [primaryKeyCamelcase]: {
              eq: id
            }
          },
          fields: request.query.fields
        })
        reply.header('location', `${app.prefix}/${res[primaryKeyCamelcase]}`)
        return res
      }
    })
  }

  const ignoredDELETERoute = ignoreRoutes.find(ignoreRoute => {
    return ignoreRoute.path === openapiPath && ignoreRoute.method === 'DELETE'
  })
  if (!ignoredDELETERoute && !entity.isView) {
    app.delete(
      `/:${primaryKeyCamelcase}`,
      {
        schema: {
          operationId: 'delete' + capitalize(entity.pluralName),
          summary: `Delete ${entity.pluralName}.`,
          description: `Delete one or more ${entity.pluralName} from the Database.`,
          params: primaryKeyParams,
          tags: [entity.table],
          querystring: {
            type: 'object',
            properties: {
              fields
            }
          },
          response: {
            200: entitySchema
          }
        }
      },
      async function (request, reply) {
        const ctx = { app: this, reply }
        const res = await entity.delete({
          ctx,
          where: {
            [primaryKeyCamelcase]: {
              eq: request.params[primaryKeyCamelcase]
            }
          },
          fields: request.query.fields
        })
        if (res.length === 0) {
          return reply.callNotFound()
        }
        return res[0]
      }
    )
  }
}

function getPrimaryKeyParams (entity, ignore) {
  const primaryKey = entity.primaryKeys.values().next().value
  const fields = entity.fields
  const field = fields[primaryKey]
  const properties = {
    [field.camelcase]: { type: mapSQLTypeToOpenAPIType(field.sqlType, ignore) }
  }

  return {
    type: 'object',
    properties
  }
}
