#! /usr/bin/env node

import { schemaComponents as basicSchemaComponents } from '@platformatic/basic/schema'
import {
  fastifyServer as server,
  schemaComponents as utilsSchemaComponents,
  watch,
  wrappedRuntime
} from '@platformatic/foundation/schema'
import { schemaComponents as serviceSchemaComponents } from '@platformatic/service/schema'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const packageJson = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'))
export const version = packageJson.version

// The application is built before _listen, which is the only thing the port guards.
export const servesWithoutPort = { development: true, production: true }

// Package-level metadata main-side preparation reads before any worker exists. It lives beside the
// schema so the light /schema subpath carries it, which is what keeps boot from importing the full
// capability package into the loader.
export const skipTracingHooks = true

const { plugins, openApiBase, $defs } = serviceSchemaComponents

export const db = {
  type: 'object',
  properties: {
    connectionString: {
      type: 'string'
    },
    schema: {
      type: 'array',
      items: {
        type: 'string'
      }
    },
    schemalock: {
      oneOf: [
        {
          type: 'boolean',
          default: false
        },
        {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              resolvePath: true
            },
            readOnly: {
              anyOf: [{ type: 'boolean' }, { type: 'string' }],
              default: false,
              description: 'Never write the schema lock file at runtime, only read it.'
            }
          }
        }
      ]
    },
    poolSize: {
      type: 'integer'
    },
    idleTimeoutMilliseconds: {
      type: 'integer'
    },
    queueTimeoutMilliseconds: {
      type: 'integer'
    },
    acquireLockTimeoutMilliseconds: {
      type: 'integer'
    },
    autoTimestamp: {
      oneOf: [
        {
          type: 'object',
          properties: {
            createdAt: {
              type: 'string',
              default: 'created_at'
            },
            updatedAt: {
              type: 'string',
              default: 'updated_at'
            }
          }
        },
        {
          type: 'boolean'
        }
      ]
    },
    graphql: {
      anyOf: [
        {
          type: 'boolean'
        },
        {
          type: 'object',
          properties: {
            graphiql: {
              type: 'boolean'
            },
            include: {
              type: 'object',
              additionalProperties: {
                type: 'boolean'
              }
            },
            ignore: {
              type: 'object',
              additionalProperties: {
                anyOf: [
                  {
                    type: 'boolean'
                  },
                  {
                    type: 'object',
                    additionalProperties: {
                      type: 'boolean'
                    }
                  }
                ]
              }
            },
            subscriptionIgnore: {
              type: 'array',
              items: {
                type: 'string'
              }
            },
            schema: {
              type: 'string'
            },
            schemaPath: {
              type: 'string',
              resolvePath: true
            },
            enabled: {
              anyOf: [{ type: 'boolean' }, { type: 'string' }]
            }
          }
        }
      ]
    },
    openapi: {
      anyOf: [
        {
          type: 'boolean'
        },
        {
          type: 'object',
          properties: {
            ...openApiBase.properties,
            allowPrimaryKeysInInput: {
              type: 'boolean',
              default: true
            },
            include: {
              type: 'object',
              additionalProperties: {
                type: 'boolean'
              }
            },
            ignore: {
              type: 'object',
              additionalProperties: {
                anyOf: [
                  {
                    type: 'boolean'
                  },
                  {
                    type: 'object',
                    additionalProperties: {
                      type: 'boolean'
                    }
                  }
                ]
              }
            },
            ignoreRoutes: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  method: { type: 'string' },
                  path: { type: 'string' }
                },
                required: ['method', 'path'],
                additionalProperties: false
              }
            },
            enabled: {
              anyOf: [{ type: 'boolean' }, { type: 'string' }]
            },
            swaggerPrefix: {
              type: 'string',
              description: 'Base URL for the OpenAPI Swagger Documentation'
            },
            ui: {
              type: 'boolean',
              default: true,
              description: 'Serve the interactive API reference UI under the documentation prefix. The JSON and YAML spec routes are always served.'
            },
            prefix: {
              type: 'string',
              description: 'Base URL for generated Platformatic DB routes'
            },
            ignoreAllReverseRoutes: {
              type: 'boolean',
              default: false
            },
            countIgnoredRelations: {
              type: 'boolean',
              default: true,
              description:
                'Whether a relation ignored through "ignoreRelationColumns" still counts when a reverse route is named. With false, the reverse route of a table that holds more than one relation to the parent and keeps exactly one navigated is named after the table, as the reverse route of a table with one mapped relation is. Every other route keeps its name.'
            }
          },
          additionalProperties: false
        }
      ]
    },
    include: {
      type: 'object',
      additionalProperties: {
        type: 'boolean'
      }
    },
    ignore: {
      type: 'object',
      // TODO add support for column-level ignore
      additionalProperties: {
        type: 'boolean'
      }
    },
    ignoreRelationColumns: {
      type: 'array',
      description:
        'Foreign key columns that the generated REST and GraphQL APIs do not navigate. Without "table" an entry applies to that column in every table.',
      items: {
        type: 'object',
        properties: {
          column: { type: 'string' },
          table: { type: 'string' },
          schema: { type: 'string' }
        },
        required: ['column'],
        additionalProperties: false
      }
    },
    limit: {
      type: 'object',
      properties: {
        default: {
          type: 'integer',
          default: 10
        },
        max: {
          type: 'integer',
          default: 100
        }
      }
    },
    events: {
      anyOf: [
        {
          type: 'boolean'
        },
        {
          type: 'object',
          properties: {
            connectionString: {
              type: 'string'
            },
            enabled: {
              anyOf: [{ type: 'boolean' }, { type: 'string' }]
            }
          },
          additionalProperties: false
        }
      ]
    },
    cache: {
      type: 'boolean'
    }
  },
  required: ['connectionString']
}

export const sharedAuthorizationRule = {
  role: {
    type: 'string',
    description: 'the role name to match the rule'
  },
  defaults: {
    type: 'object',
    description: 'defaults for entity creation',
    additionalProperties: {
      type: 'string'
    }
  },
  find: {
    $ref: '#/$defs/crud-operation-auth'
  },
  save: {
    $ref: '#/$defs/crud-operation-auth'
  },
  insert: {
    $ref: '#/$defs/crud-operation-auth'
  },
  delete: {
    $ref: '#/$defs/crud-operation-auth'
  },
  updateMany: {
    $ref: '#/$defs/crud-operation-auth'
  }
}

export const authorization = {
  type: 'object',
  properties: {
    adminSecret: {
      type: 'string',
      description:
        'The password should be used to access routes under /_admin prefix and for admin access to REST and GraphQL endpoints with X-PLATFORMATIC-ADMIN-SECRET header.'
    },
    roleKey: {
      type: 'string',
      description: 'The user metadata key to store user roles',
      default: 'X-PLATFORMATIC-ROLE'
    },
    rolePath: {
      type: 'string',
      description: 'The user metadata path to store user roles'
    },
    anonymousRole: {
      type: 'string',
      description: 'The role name for anonymous users',
      default: 'anonymous'
    },
    jwt: {
      type: 'object',
      additionalProperties: true,
      properties: {
        secret: {
          oneOf: [
            {
              type: 'string',
              description: 'the shared secret for JWT'
            },
            {
              type: 'object',
              description: 'the JWT secret configuration (see: https://github.com/fastify/fastify-jwt#secret-required)',
              additionalProperties: true
            }
          ]
        },
        namespace: {
          type: 'string',
          description: 'the namespace for JWT custom claims'
        },
        jwks: {
          oneOf: [
            {
              type: 'boolean'
            },
            {
              // shall we replicate here all the options in https://github.com/nearform/get-jwks#options
              type: 'object',
              additionalProperties: true
            }
          ]
        }
      }
    },
    webhook: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'the webhook url'
        }
      },
      additionalProperties: false
    },
    rules: {
      type: 'array',
      items: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: {
              entity: {
                type: 'string',
                description: "the DB entity type to which the rule applies, use '*' to apply the rule to all entities"
              },
              ...sharedAuthorizationRule
            },
            required: ['role'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              entities: {
                type: 'array',
                description: "the DB entity types to which the rule applies, use '*' to apply the rule to all entities",
                items: {
                  type: 'string'
                }
              },
              ...sharedAuthorizationRule
            },
            required: ['role'],
            additionalProperties: false
          }
        ]
      }
    }
  },
  additionalProperties: false
}

export const migrations = {
  type: 'object',
  properties: {
    dir: {
      type: 'string',
      resolvePath: true,
      description: 'The path to the directory containing the migrations.'
    },
    table: {
      type: 'string',
      description: 'Table created to track schema version.',
      default: 'versions'
    },
    validateChecksums: {
      type: 'boolean',
      default: true,
      description:
        'Validate the checksums of already-applied migrations before running new ones. Matches the default of the underlying Postgrator library.'
    },
    outOfOrder: {
      type: 'string',
      enum: ['error', 'ignore'],
      default: 'error',
      description:
        'What to do with a migration below the current database version that is not recorded as applied, for example one that arrives from a parallel branch after a higher numbered one already ran. "error" fails a forward or same version apply and lists the files, "ignore" skips it.'
    },
    autoApply: {
      description: 'Whether to automatically apply migrations when running the migrate command.',
      anyOf: [
        {
          type: 'boolean',
          default: false
        },
        {
          type: 'string'
        }
      ]
    },
    newline: {
      type: 'string',
      description:
        'Force line ending on file when generating checksum. Value should be either CRLF (windows) or LF (unix/mac).'
    },
    currentSchema: {
      type: 'string',
      description:
        "For Postgres and MS SQL Server(will ignore for another DBs). Specifies schema to look to when validating `versions` table columns. For Postgres, run's `SET search_path = currentSchema` prior to running queries against db."
    },
    lock: {
      type: 'boolean',
      default: false,
      description:
        'Take a lock on the database while applying or rolling back migrations, so that concurrent runs that all set it happen one after the other. Supported on PostgreSQL, MySQL and MariaDB.'
    },
    lockTimeout: {
      type: 'integer',
      minimum: 0,
      maximum: 2147483647,
      default: 60000,
      description:
        'How long, in milliseconds, a run keeps trying to take the migrations lock before it fails. With 0 it tries once.'
    },
    naming: {
      type: 'string',
      enum: ['sequence', 'timestamp'],
      default: 'sequence',
      description:
        'How the migrations create command names a new migration. "sequence" uses the next number (001, 002), "timestamp" uses the current UTC date and time (20260115103000), which two branches rarely both pick.'
    }
  },
  additionalProperties: false,
  required: ['dir']
}

export const types = {
  type: 'object',
  properties: {
    autogenerate: {
      anyOf: [
        {
          type: 'string'
        },
        {
          type: 'boolean'
        }
      ],
      description: 'Should types be auto generated.'
    },
    dir: {
      type: 'string',
      resolvePath: true,
      description: 'The path to the directory the types should be generated in.'
    }
  },
  additionalProperties: false
}

export const schemaComponents = {
  db,
  sharedAuthorizationRule,
  authorization,
  migrations,
  types
}

export const schema = {
  $id: `https://schemas.platformatic.dev/@platformatic/db/${packageJson.version}.json`,
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Platformatic Database Config',
  type: 'object',
  properties: {
    basePath: {
      type: 'string'
    },
    server: {
      ...server,
      properties: {
        ...server.properties,
        pluginTimeout: {
          ...server.properties.pluginTimeout,
          default: 60 * 1000
        }
      }
    },
    db,
    authorization,
    migrations,
    types,
    plugins,
    application: basicSchemaComponents.application,
    tracing: utilsSchemaComponents.tracing,
    runtime: wrappedRuntime,
    watch: {
      anyOf: [
        watch,
        {
          type: 'boolean'
        },
        {
          type: 'string'
        }
      ]
    },
    $schema: {
      type: 'string'
    },
    module: {
      type: 'string'
    }
  },
  additionalProperties: false,
  required: ['db'],
  $defs: {
    ...$defs,
    'crud-operation-auth': {
      oneOf: [
        {
          type: 'object',
          description: 'CRUD operation authorization config',
          properties: {
            checks: {
              description: 'checks for the operation',
              type: 'object',
              additionalProperties: {
                if: {
                  type: 'object'
                },
                then: {
                  type: 'object',
                  properties: {
                    eq: { type: 'string' },
                    in: { type: 'string' },
                    nin: { type: 'string' },
                    nen: { type: 'string' },
                    gt: { type: 'string' },
                    gte: { type: 'string' },
                    lt: { type: 'string' },
                    lte: { type: 'string' }
                  },
                  additionalProperties: false
                },
                else: {
                  type: 'string'
                }
              }
            },
            fields: {
              type: 'array',
              description: 'array of enabled field for the operation',
              items: {
                type: 'string'
              }
            }
          },
          additionalProperties: false
        },
        {
          type: 'boolean',
          description: 'true if enabled (with not authorization constraints enabled)'
        }
      ]
    }
  }
}

/* c8 ignore next 3 */
if (process.argv[1] === import.meta.filename) {
  console.log(JSON.stringify(schema, null, 2))
}
