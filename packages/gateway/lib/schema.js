#! /usr/bin/env node

import { schemaComponents as basicSchemaComponents } from '@platformatic/basic'
import {
  fastifyServer as server,
  schemaComponents as utilsSchemaComponents,
  watch,
  wrappedRuntime
} from '@platformatic/foundation'
import { schemaComponents as applicationSchemaComponents } from '@platformatic/service'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const { $defs, graphqlBase, openApiBase, plugins } = applicationSchemaComponents

export const packageJson = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'))
export const version = packageJson.version

export const openApiApplication = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    file: { type: 'string', resolvePath: true },
    prefix: { type: 'string' },
    config: { type: 'string', resolvePath: true },
    validation: {
      type: 'string',
      enum: ['full', 'none'],
      default: 'full',
      description:
        'Whether the gateway validates incoming requests against the OpenAPI schema of the application before proxying them. "full" compiles a validator for the body, params, querystring and headers of every operation and answers 400 at the gateway when a request does not match. "none" compiles no validator: requests that pass Fastify parsing are forwarded to the upstream application as they are, which stays responsible for validating them.'
    }
  },
  anyOf: [{ required: ['url'] }, { required: ['file'] }],
  additionalProperties: false
}

export const entityResolver = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    argsAdapter: {
      anyOf: [{ typeof: 'function' }, { type: 'string' }]
    },
    partialResults: {
      anyOf: [{ typeof: 'function' }, { type: 'string' }]
    }
  },
  required: ['name'],
  additionalProperties: false
}

export const entities = {
  type: 'object',
  patternProperties: {
    '^.*$': {
      type: 'object',
      properties: {
        pkey: { type: 'string' },
        resolver: entityResolver,
        fkeys: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              field: { type: 'string' },
              as: { type: 'string' },
              pkey: { type: 'string' },
              subgraph: { type: 'string' },
              resolver: entityResolver
            },
            required: ['type']
          }
        },
        many: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              fkey: { type: 'string' },
              as: { type: 'string' },
              pkey: { type: 'string' },
              subgraph: { type: 'string' },
              resolver: entityResolver
            },
            required: ['type', 'fkey', 'resolver']
          }
        }
      }
    }
  }
}

export const graphqlApplication = {
  anyOf: [
    { type: 'boolean' },
    {
      type: 'object',
      properties: {
        host: { type: 'string' },
        name: { type: 'string' },
        graphqlEndpoint: { type: 'string', default: '/graphql' },
        composeEndpoint: { type: 'string', default: '/.well-known/graphql-composition' },
        file: { type: 'string', resolvePath: true },
        entities
      },
      additionalProperties: false
    }
  ]
}

export const graphqlComposerOptions = {
  type: 'object',
  properties: {
    ...graphqlBase.properties,
    // TODO support subscriptions, subscriptions: { type: 'boolean', default: false },
    onSubgraphError: { typeof: 'function' },
    defaultArgsAdapter: {
      oneOf: [{ typeof: 'function' }, { type: 'string' }]
    },
    entities,
    addEntitiesResolvers: { type: 'boolean', default: false }
  },
  additionalProperties: false
}

export const deduplicationRoute = {
  type: 'object',
  properties: {
    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'] },
    methods: {
      type: 'array',
      items: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'] }
    },
    path: { type: 'string' }
  },
  required: ['path'],
  anyOf: [{ required: ['method'] }, { required: ['methods'] }],
  additionalProperties: false
}

export const deduplicationStorage = {
  anyOf: [
    {
      type: 'object',
      properties: {
        adapter: { type: 'string', const: 'memory', default: 'memory' }
      },
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        adapter: { type: 'string', const: 'valkey' },
        url: { type: 'string' },
        prefix: { type: 'string' }
      },
      required: ['adapter', 'url'],
      additionalProperties: false
    }
  ]
}

export const deduplication = {
  type: 'object',
  properties: {
    enabled: {
      anyOf: [{ type: 'boolean' }, { type: 'string' }]
    },
    storage: deduplicationStorage,
    methods: {
      type: 'array',
      items: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'] },
      default: ['GET', 'HEAD']
    },
    headers: {
      type: 'array',
      items: { type: 'string' },
      default: ['authorization', 'accept', 'accept-encoding', 'accept-language']
    },
    skipHeaders: {
      type: 'array',
      items: { type: 'string' },
      default: ['cookie']
    },
    routes: {
      type: 'array',
      items: deduplicationRoute
    },
    key: { type: 'string', resolvePath: true },
    timeout: { type: 'integer', minimum: 0, default: 1000 },
    retries: { type: 'integer', minimum: 0, default: 3 },
    ttl: { type: 'integer', minimum: 0, default: 10000 },
    lockTtl: { type: 'integer', minimum: 0, default: 500 }
  },
  additionalProperties: false
}

export const loadShedding = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean', default: true },
    classifier: {
      type: 'string',
      resolvePath: true,
      description:
        'Path to a module exporting a function which receives the request and returns the name of its priority.'
    },
    priorities: {
      type: 'object',
      description:
        'The priorities which can be shed, by name. Requests with any other priority are always proxied.',
      additionalProperties: {
        type: 'object',
        properties: {
          maxELU: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description:
              'Requests with this priority are limited while the mean event loop utilization of the workers ' +
              'of the application they target is above this value.'
          },
          concurrency: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description:
              'How many requests with this priority can be in flight to the application while it is above maxELU. ' +
              'With 0 they are all rejected.'
          },
          maxWait: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description:
              'How long a request above the concurrency can wait for one in flight to complete, in milliseconds, ' +
              'before it is rejected. With 0 it is rejected right away.'
          },
          maxQueue: {
            type: 'integer',
            minimum: 0,
            default: 1024,
            description: 'How many requests with this priority can wait at the same time, for each application.'
          }
        },
        required: ['maxELU'],
        additionalProperties: false
      }
    },
    statusCode: { type: 'integer', minimum: 400, maximum: 599, default: 503 },
    retryAfter: {
      type: 'integer',
      minimum: 0,
      default: 10,
      description: 'The value of the Retry-After header of rejected requests, in seconds. 0 omits the header.'
    },
    maxAge: {
      type: 'integer',
      minimum: 0,
      default: 5000,
      description:
        'How old the load of an application can be, in milliseconds, before it is ignored and no request is rejected.'
    }
  },
  required: ['classifier', 'priorities'],
  additionalProperties: false
}

export const compression = {
  anyOf: [
    { type: 'boolean' },
    { type: 'string' },
    {
      type: 'object',
      properties: {
        // The runtime's own `enabled` of an application: a boolean, a string, or booleans by environment
        enabled: utilsSchemaComponents.applications.items.properties.enabled,
        encodings: {
          type: 'array',
          items: { type: 'string', enum: ['br', 'gzip', 'deflate'] },
          minItems: 1,
          description: 'The encodings to offer, in order of preference. Defaults to ["br", "gzip"].'
        },
        brotli: {
          type: 'object',
          properties: {
            quality: {
              type: 'integer',
              minimum: 0,
              maximum: 11,
              description: 'The brotli quality. Defaults to 4.'
            }
          },
          additionalProperties: false
        },
        gzip: {
          type: 'object',
          properties: {
            level: {
              type: 'integer',
              minimum: -1,
              maximum: 9,
              description: 'The gzip and deflate level. Defaults to 6.'
            }
          },
          additionalProperties: false
        },
        threshold: {
          type: 'integer',
          minimum: 0,
          description:
            'Responses whose Content-Length is smaller than this number of bytes are not compressed. Defaults to 1024.'
        },
        exclude: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Paths whose responses are never compressed, for instance routes compressed by a CDN. ' +
            'A "*" matches any sequence of characters, so "/assets/*" excludes everything under "/assets/".'
        }
      },
      additionalProperties: false
    }
  ],
  description:
    'Compress the responses of the proxied applications. When enabled, the applications running in the runtime ' +
    'are asked for uncompressed responses, so that each response is only compressed once, by the gateway.'
}

export const gateway = {
  type: 'object',
  properties: {
    applications: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          enabled: {
            anyOf: [
              { type: 'boolean' },
              { type: 'string' },
              {
                type: 'object',
                additionalProperties: { type: 'boolean' }
              }
            ],
            default: true
          },
          origin: { type: 'string' },
          openapi: openApiApplication,
          graphql: graphqlApplication,
          proxy: {
            anyOf: [
              { type: 'boolean', const: false },
              {
                type: 'object',
                properties: {
                  methods: {
                    type: 'array',
                    // Note: HEAD is purposely not included as it makes sense only if there is a GET route
                    items: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'] },
                    default: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']
                  },
                  routes: {
                    type: 'array',
                    items: { type: 'string' },
                    default: ['/', '/*']
                  },
                  upstream: { type: 'string' },
                  prefix: { type: 'string' },
                  rewritePrefix: { type: 'string' },
                  rewriteLocationHeader: { type: 'boolean' },
                  hostname: { type: 'string' },
                  proxyPayloads: { type: 'boolean' },
                  headers: {
                    type: 'object',
                    additionalProperties: { type: ['string', 'null'] }
                  },
                  responseHeaders: {
                    type: 'object',
                    additionalProperties: { type: ['string', 'null'] }
                  },
                  custom: {
                    type: 'object',
                    properties: {
                      path: { type: 'string' },
                      options: {
                        type: 'object',
                        additionalProperties: true
                      }
                    },
                    required: ['path'],
                    additionalProperties: false
                  },
                  deduplication,
                  compression: {
                    type: 'boolean',
                    description:
                      'Set to false to leave the responses of this application alone: they are not compressed by ' +
                      'the gateway and the Accept-Encoding header of the client is forwarded as it is.'
                  },
                  ws: {
                    type: 'object',
                    properties: {
                      upstream: { type: 'string' },
                      reconnect: {
                        type: 'object',
                        properties: {
                          pingInterval: { type: 'number' },
                          maxReconnectionRetries: { type: 'number' },
                          reconnectInterval: { type: 'number' },
                          reconnectDecay: { type: 'number' },
                          connectionTimeout: { type: 'number' },
                          reconnectOnClose: { type: 'boolean' },
                          logs: { type: 'boolean' }
                        }
                      },
                      hooks: {
                        type: 'object',
                        properties: {
                          path: { type: 'string' }
                        },
                        required: ['path'],
                        additionalProperties: false
                      }
                    },
                    required: [],
                    additionalProperties: false
                  }
                },
                required: [],
                additionalProperties: false
              }
            ]
          }
        },
        required: ['id'],
        additionalProperties: false
      }
    },
    handler: { type: 'string' },
    wrappingHandler: { type: 'string' },
    deduplication,
    loadShedding,
    compression,
    openapi: openApiBase,
    graphql: graphqlComposerOptions,
    addEmptySchema: { type: 'boolean', default: false },
    refreshTimeout: { type: 'integer', minimum: 0, default: 1000 },
    restartOnApplicationChange: {
      type: 'boolean',
      default: true,
      description:
        'Restart the gateway when an application is added to or removed from the runtime, so it can recompose ' +
        'its routes. Set to false for a gateway that does not route from the application registry — restarting ' +
        'it closes its listening socket, which for a single-worker entrypoint means the runtime has no open port ' +
        'until the replacement worker boots.'
    },
    passthroughContentTypes: {
      type: 'array',
      items: { type: 'string' },
      default: ['multipart/form-data', 'application/octet-stream'],
      description: 'Content types that should be passed through without parsing to enable proxying'
    }
  },
  required: [],
  default: {},
  additionalProperties: false
}

export const types = {
  type: 'object',
  properties: {
    autogenerate: {
      type: 'boolean'
    },
    dir: {
      description: 'The path to the directory the types should be generated in.',
      type: 'string',
      default: 'types',
      resolvePath: true
    }
  },
  additionalProperties: false
}

export const schemaComponents = {
  openApiApplication,
  entityResolver,
  entities,
  graphqlApplication,
  graphqlComposerOptions,
  deduplicationRoute,
  deduplicationStorage,
  deduplication,
  loadShedding,
  compression,
  gateway,
  types
}

export const schema = {
  $id: `https://schemas.platformatic.dev/@platformatic/gateway/${packageJson.version}.json`,
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Platformatic Gateway Config',
  type: 'object',
  properties: {
    basePath: {
      type: 'string'
    },
    server,
    gateway,
    types,
    plugins,
    application: basicSchemaComponents.application,
    runtime: wrappedRuntime,
    telemetry: utilsSchemaComponents.telemetry,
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
  $defs
}

/* c8 ignore next 3 */
if (process.argv[1] === import.meta.filename) {
  console.log(JSON.stringify(schema, null, 2))
}
