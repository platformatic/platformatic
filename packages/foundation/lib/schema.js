// The sentinel a capability's servesWithoutPort returns to defer the serving decision to the
// started worker rather than deciding it at load. Defined here, in the light schema module, so the
// capability schemas that declare it and the loader's serving predicate share one value.
export const workerServesWithoutPort = 'worker'

export function overridableValue (spec, defaultValue) {
  const res = {
    anyOf: [spec, { type: 'string' }]
  }

  if (defaultValue !== undefined) {
    res.default = defaultValue
  }

  return res
}

export function removeDefaults (schema) {
  const cloned = structuredClone(schema)

  for (const value of Object.values(cloned.properties)) {
    delete value.default
  }

  return cloned
}

export function omitProperties (obj, properties) {
  if (!Array.isArray(properties)) {
    properties = [properties]
  }

  const omitted = structuredClone(obj)
  for (const prop of properties) {
    delete omitted[prop]
  }
  return omitted
}

// Resolves an `enabled` value of the shape of `application.properties.enabled` against an environment
// (`production` or `development`): a boolean, a boolean string (anything but 'false' enables), or an
// object of booleans by environment. A missing value, or an environment the object does not name, enables.
export function isEnabled (enabled, environment) {
  if (typeof enabled === 'undefined') {
    return true
  }

  if (typeof enabled === 'string') {
    return enabled !== 'false'
  }

  if (typeof enabled === 'object' && enabled !== null) {
    return enabled[environment] ?? true
  }

  return enabled
}

export const env = {
  type: 'object',
  additionalProperties: {
    type: 'string'
  }
}

export const workers = {
  anyOf: [
    { type: 'integer', minimum: 1 },
    { type: 'string' },
    {
      type: 'object',
      properties: {
        static: { type: 'integer', minimum: 1 },
        dynamic: { type: 'boolean' },
        minimum: { type: 'integer', minimum: 1 },
        maximum: { type: 'integer', minimum: 0 },
        total: { type: 'integer', minimum: 1 },
        maxMemory: { type: 'number', minimum: 0 },
        eluThreshold: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
        heapThresholdMb: { type: 'number', exclusiveMinimum: 0 },
        processIntervalMs: { type: 'number', minimum: 0 },
        maxScaleUpStep: { type: 'integer', minimum: 1 },
        redistributionMs: { type: 'number', minimum: 0 },
        alphaUp: { type: 'number', minimum: 0, maximum: 1 },
        alphaDown: { type: 'number', minimum: 0, maximum: 1 },
        betaUp: { type: 'number', minimum: 0, maximum: 1 },
        betaDown: { type: 'number', minimum: 0, maximum: 1 },
        cooldowns: {
          type: 'object',
          properties: {
            scaleUpAfterScaleUpMs: { type: 'number', minimum: 0 },
            scaleUpAfterScaleDownMs: { type: 'number', minimum: 0 },
            scaleDownAfterScaleUpMs: { type: 'number', minimum: 0 },
            scaleDownAfterScaleDownMs: { type: 'number', minimum: 0 }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    }
  ]
}

export const preload = {
  anyOf: [
    { type: 'string', resolvePath: true },
    {
      type: 'array',
      items: {
        type: 'string',
        resolvePath: true
      }
    }
  ]
}

const extension = {
  anyOf: [
    { type: 'string', resolvePath: true },
    {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          resolvePath: true
        },
        options: {
          type: 'object',
          additionalProperties: true
        },
        build: {
          type: 'boolean',
          default: false
        }
      }
    }
  ]
}

export const extensions = {
  anyOf: [
    ...extension.anyOf,
    {
      type: 'array',
      items: extension
    }
  ]
}

export const watch = {
  type: 'object',
  properties: {
    enabled: {
      default: true,
      anyOf: [
        {
          type: 'boolean'
        },
        {
          type: 'string'
        }
      ]
    },
    allow: {
      type: 'array',
      items: {
        type: 'string'
      },
      minItems: 1,
      nullable: true,
      default: null
    },
    ignore: {
      type: 'array',
      items: {
        type: 'string'
      },
      nullable: true,
      default: null
    }
  },
  additionalProperties: false
}

export const cors = {
  type: 'object',
  $comment: 'See https://github.com/fastify/fastify-cors',
  properties: {
    origin: {
      anyOf: [
        { type: 'boolean' },
        { type: 'string' },
        {
          type: 'array',
          items: {
            anyOf: [
              {
                type: 'string'
              },
              {
                type: 'object',
                properties: {
                  regexp: {
                    type: 'string'
                  }
                },
                required: ['regexp']
              }
            ]
          }
        },
        {
          type: 'object',
          properties: {
            regexp: {
              type: 'string'
            }
          },
          required: ['regexp']
        }
      ]
    },
    methods: {
      type: 'array',
      items: {
        type: 'string'
      }
    },
    allowedHeaders: {
      type: 'string',
      description: 'Comma separated string of allowed headers.'
    },
    exposedHeaders: {
      anyOf: [
        {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        {
          type: 'string',
          description: 'Comma separated string of exposed headers.'
        }
      ]
    },
    credentials: {
      type: 'boolean'
    },
    maxAge: {
      type: 'integer'
    },
    preflightContinue: {
      type: 'boolean',
      default: false
    },
    optionsSuccessStatus: {
      type: 'integer',
      default: 204
    },
    preflight: {
      type: 'boolean',
      default: true
    },
    strictPreflight: {
      type: 'boolean',
      default: true
    },
    hideOptionsRoute: {
      type: 'boolean',
      default: true
    }
  },
  additionalProperties: false
}

export const logger = {
  type: 'object',
  properties: {
    level: {
      type: 'string',
      minLength: 1,
      description: 'A standard Pino log level or a level defined in customLevels.'
    },
    transport: {
      anyOf: [
        {
          type: 'object',
          properties: {
            target: {
              type: 'string',
              resolveModule: true
            },
            options: {
              type: 'object'
            }
          },
          additionalProperties: false
        },
        {
          type: 'object',
          properties: {
            targets: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  target: {
                    anyOf: [
                      { type: 'string', resolveModule: true },
                      { type: 'string', resolvePath: true }
                    ]
                  },
                  options: {
                    type: 'object'
                  },
                  level: {
                    type: 'string'
                  }
                },
                additionalProperties: false
              }
            },
            options: {
              type: 'object'
            }
          },
          additionalProperties: false
        }
      ]
    },
    pipeline: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          resolveModule: true
        },
        options: {
          type: 'object'
        }
      },
      additionalProperties: false
    },
    formatters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          resolvePath: true
        }
      },
      required: ['path'],
      additionalProperties: false
    },
    timestamp: {
      enum: ['epochTime', 'unixTime', 'nullTime', 'isoTime']
    },
    redact: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' }
        },
        censor: {
          type: 'string',
          default: '[redacted]'
        },
        remove: {
          type: 'boolean',
          description:
            'Remove the redacted keys entirely instead of replacing their values with the censor. Defaults to false.'
        }
      },
      required: ['paths'],
      additionalProperties: false
    },
    base: {
      anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }]
    },
    messageKey: {
      type: 'string'
    },
    timestampKey: {
      type: 'string',
      minLength: 1,
      description: 'The key used for the timestamp in emitted logs. Defaults to time.'
    },
    levelKey: {
      type: 'string',
      minLength: 1,
      description: 'The key used for the level in emitted logs. Defaults to level.'
    },
    customLevels: {
      type: 'object',
      additionalProperties: true
    },
    levelVal: {
      type: 'integer',
      description: 'The numeric value of the level defined in level, when it is not one of the standard pino levels.'
    },
    useOnlyCustomLevels: {
      type: 'boolean',
      description: 'Only use the levels defined in customLevels and omit the standard pino ones.'
    },
    levelComparison: {
      type: 'string',
      enum: ['ASC', 'DESC'],
      description:
        'How log levels are compared to the logger level. Use DESC when lower values are more severe. Defaults to ASC.'
    },
    msgPrefix: {
      type: 'string',
      description: 'A string prefixed to every message, including the ones of child loggers.'
    },
    nestedKey: {
      type: 'string',
      description: 'The key under which any logged object is placed.'
    },
    errorKey: {
      type: 'string',
      description: 'The key used for the serialized error in the log object. Defaults to err.'
    },
    depthLimit: {
      type: 'integer',
      description:
        'The stringification limit at a specific nesting depth when logging circular objects. Defaults to 5.'
    },
    edgeLimit: {
      type: 'integer',
      description:
        'The stringification limit of properties or elements when logging a circular object or array. Defaults to 100.'
    },
    crlf: {
      type: 'boolean',
      description: 'Terminate each log line with \\r\\n instead of \\n. Defaults to false.'
    },
    enabled: {
      type: 'boolean',
      description: 'Set to false to disable logging entirely. Defaults to true.'
    },
    openTelemetryExporter: {
      type: 'object',
      properties: {
        protocol: {
          type: 'string',
          enum: ['grpc', 'http']
        },
        url: {
          type: 'string'
        }
      },
      required: ['protocol', 'url'],
      additionalProperties: false
    }
  },
  default: {},
  additionalProperties: true
}

export const server = {
  type: 'object',
  properties: {
    hostname: {
      type: 'string'
    },
    port: {
      anyOf: [{ type: 'integer' }, { type: 'string' }]
    },
    portAssignment: {
      type: 'string',
      enum: ['shared', 'perWorkerIncrement'],
      description:
        'Configures how the port is assigned when the application runs multiple workers. When set to shared (the default), all workers listen on the same port (which requires SO_REUSEPORT support). When set to perWorkerIncrement, each worker listens on its own port, starting from port (worker 0) and incrementing by one for each additional worker.'
    },
    backlog: {
      type: 'integer',
      description: 'The maximum length of the queue of pending connections'
    },
    keepAliveTimeout: {
      type: 'integer',
      minimum: 0,
      description:
        'The number of milliseconds of inactivity a server needs to wait for additional incoming data, after it has finished writing the last response, before a socket will be destroyed. When running behind a load balancer, set it higher than the load balancer idle timeout.'
    },
    headersTimeout: {
      type: 'integer',
      minimum: 0,
      description:
        'The number of milliseconds to wait to receive the complete HTTP headers from the client. It should be greater than keepAliveTimeout.'
    },
    http2: {
      type: 'boolean'
    },
    https: {
      type: 'object',
      properties: {
        allowHTTP1: {
          type: 'boolean'
        },
        key: {
          anyOf: [
            {
              type: 'string'
            },
            {
              type: 'object',
              properties: {
                path: {
                  type: 'string',
                  resolvePath: true
                }
              },
              additionalProperties: false
            },
            {
              type: 'array',
              items: {
                anyOf: [
                  {
                    type: 'string'
                  },
                  {
                    type: 'object',
                    properties: {
                      path: {
                        type: 'string',
                        resolvePath: true
                      }
                    },
                    additionalProperties: false
                  }
                ]
              }
            }
          ]
        },
        cert: {
          anyOf: [
            {
              type: 'string'
            },
            {
              type: 'object',
              properties: {
                path: {
                  type: 'string',
                  resolvePath: true
                }
              },
              additionalProperties: false
            },
            {
              type: 'array',
              items: {
                anyOf: [
                  {
                    type: 'string'
                  },
                  {
                    type: 'object',
                    properties: {
                      path: {
                        type: 'string',
                        resolvePath: true
                      }
                    },
                    additionalProperties: false
                  }
                ]
              }
            }
          ]
        },
        requestCert: {
          type: 'boolean'
        },
        rejectUnauthorized: {
          type: 'boolean'
        }
      },
      additionalProperties: false,
      required: ['key', 'cert']
    }
  },
  additionalProperties: false
}

export const fastifyServer = {
  type: 'object',
  properties: {
    errorHandler: {
      anyOf: [
        { type: 'string', resolveModule: true },
        { type: 'string', resolvePath: true }
      ]
    },
    // TODO add support for level
    hostname: {
      type: 'string'
    },
    port: server.properties.port,
    portAssignment: server.properties.portAssignment,
    backlog: server.properties.backlog,
    pluginTimeout: {
      type: 'integer'
    },
    healthCheck: {
      anyOf: [
        { type: 'boolean' },
        {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            interval: { type: 'integer' }
          },
          additionalProperties: true
        }
      ]
    },
    ignoreTrailingSlash: {
      type: 'boolean'
    },
    ignoreDuplicateSlashes: {
      type: 'boolean'
    },
    connectionTimeout: {
      type: 'integer'
    },
    keepAliveTimeout: {
      type: 'integer',
      default: 5000
    },
    maxRequestsPerSocket: {
      type: 'integer'
    },
    forceCloseConnections: {
      anyOf: [{ type: 'boolean' }, { type: 'string', pattern: '^idle$' }]
    },
    requestTimeout: {
      type: 'integer'
    },
    bodyLimit: {
      type: 'integer'
    },
    maxParamLength: {
      type: 'integer'
    },
    disableRequestLogging: {
      type: 'boolean'
    },
    exposeHeadRoutes: {
      type: 'boolean'
    },
    logger: {
      anyOf: [{ type: 'boolean' }, logger]
    },
    loggerInstance: {
      type: 'object'
    },
    serializerOpts: {
      type: 'object',
      properties: {
        schema: {
          type: 'object'
        },
        ajv: {
          type: 'object'
        },
        rounding: {
          type: 'string',
          enum: ['floor', 'ceil', 'round', 'trunc'],
          default: 'trunc'
        },
        debugMode: {
          type: 'boolean'
        },
        mode: {
          type: 'string',
          enum: ['debug', 'standalone']
        },
        largeArraySize: {
          anyOf: [{ type: 'integer' }, { type: 'string' }],
          default: 20000
        },
        largeArrayMechanism: {
          type: 'string',
          enum: ['default', 'json-stringify'],
          default: 'default'
        }
      }
    },
    ajv: {
      type: 'object',
      description:
        'Options for the Fastify request-validation Ajv instance (the Fastify `ajv` server option). Only `customOptions` is configurable from the config file; for example set `customOptions.coerceTypes` to `false` to reject empty strings on fields that allow the `null` type instead of coercing them to `null`.',
      properties: {
        customOptions: {
          type: 'object',
          additionalProperties: true
        }
      },
      additionalProperties: false
    },
    caseSensitive: {
      type: 'boolean'
    },
    requestIdHeader: {
      anyOf: [{ type: 'string' }, { type: 'boolean', const: false }]
    },
    requestIdLogLabel: {
      type: 'string'
    },
    jsonShorthand: {
      type: 'boolean'
    },
    trustProxy: {
      anyOf: [
        { type: 'boolean' },
        { type: 'string' },
        {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        { type: 'integer' }
      ]
    },
    http2: server.properties.http2,
    https: server.properties.https,
    cors
  },
  additionalProperties: false
}

export const undiciInterceptor = {
  type: 'object',
  properties: {
    module: {
      type: 'string'
    },
    options: {
      type: 'object',
      additionalProperties: true
    }
  },
  required: ['module', 'options']
}

export const health = {
  type: 'object',
  default: {},
  properties: {
    enabled: overridableValue({ type: 'boolean' }, true),
    interval: overridableValue({ type: 'number', minimum: 0 }, 30000),
    gracePeriod: overridableValue({ type: 'number', minimum: 0 }, 30000),
    maxUnhealthyChecks: overridableValue({ type: 'number', minimum: 1 }, 10),
    maxELU: overridableValue({ type: 'number', minimum: 0, maximum: 1 }, 0.99),
    maxELULogLevel: {
      type: 'string',
      oneOf: [{ enum: ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] }, { type: 'string', pattern: '^\\{.+\\}$' }],
      default: 'error'
    },
    maxEventLoopDelay: overridableValue({ type: 'number', minimum: 0 }),
    maxEventLoopDelayP99: overridableValue({ type: 'number', minimum: 0 }),
    maxHeapUsed: overridableValue({ type: 'number', minimum: 0, maximum: 1 }, 0.99),
    maxHeapUsedLogLevel: {
      type: 'string',
      oneOf: [{ enum: ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] }, { type: 'string', pattern: '^\\{.+\\}$' }],
      default: 'error'
    },
    maxHeapTotal: overridableValue({ type: 'number', minimum: 0 }, 4 * Math.pow(1024, 3)), // 4GB
    maxYoungGeneration: overridableValue({ type: 'number', minimum: 0 }, 128 * Math.pow(1024, 2)), // 128MB,
    codeRangeSize: overridableValue({ type: 'number', minimum: 0 }, 268435456),
    bufferPoolSize: overridableValue({ type: 'number', minimum: 0 }, 256 * 1024), // 256KB
    defaultHighWaterMark: overridableValue({ type: 'number', minimum: 0 }, 256 * 1024) // 256KB
  },
  additionalProperties: false
}

export const healthWithoutDefaults = removeDefaults(health)

const healthProbeEndpoint = {
  anyOf: [
    { type: 'boolean' },
    {
      type: 'object',
      properties: {
        endpoint: { type: 'string' },
        success: {
          type: 'object',
          properties: {
            statusCode: { type: 'number' },
            body: { type: 'string' }
          },
          additionalProperties: false
        },
        fail: {
          type: 'object',
          properties: {
            statusCode: { type: 'number' },
            body: { type: 'string' }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    }
  ]
}

export const openTelemetryExporter = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: ['console', 'otlp', 'zipkin', 'memory', 'file'],
      default: 'console'
    },
    options: {
      type: 'object',
      description: 'Options for the exporter. These are passed directly to the exporter.',
      properties: {
        url: {
          type: 'string',
          description: 'The URL to send the traces to. Not used for console or memory exporters.'
        },
        headers: {
          type: 'object',
          description: 'Headers to send to the exporter. Not used for console or memory exporters.'
        },
        path: {
          type: 'string',
          description: 'The path to write the traces to. Only for file exporter.'
        },
        protocol: {
          type: 'string',
          enum: ['http', 'grpc'],
          description: 'The OTLP transport protocol to use. Only for the otlp exporter. Defaults to http.'
        },
        transport: {
          type: 'string',
          enum: ['http', 'grpc'],
          description: 'Alias for protocol. Only for the otlp exporter. Defaults to http.'
        }
      }
    },
    additionalProperties: false
  }
}

export const tracing = {
  type: 'object',
  properties: {
    enabled: {
      anyOf: [
        {
          type: 'boolean'
        },
        {
          type: 'string'
        }
      ]
    },
    applicationName: {
      type: 'string',
      description: 'The name of the application. Defaults to the folder name if not specified.'
    },
    version: {
      type: 'string',
      description: 'The version of the application (optional)'
    },
    skip: {
      type: 'array',
      description:
        'An array of paths to skip when creating spans. Useful for health checks and other endpoints that do not need to be traced.',
      items: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The path to skip. Can be a string or a regex.'
          },
          method: {
            description: 'HTTP method to skip',
            type: 'string',
            enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']
          }
        }
      }
    },
    exporter: {
      anyOf: [
        {
          type: 'array',
          items: openTelemetryExporter
        },
        openTelemetryExporter
      ]
    },
    diagLogger: {
      anyOf: [
        {
          type: 'boolean'
        },
        {
          type: 'string'
        }
      ],
      description:
        'Enable the OpenTelemetry diagnostic logger. Diagnostic messages are forwarded to the Platformatic global logger using the current logger level.'
    },
    sampler: {
      description:
        'How much to trace. Omitted, everything is recorded. Either a type out of the set OpenTelemetry defines for OTEL_TRACES_SAMPLER, or a package exporting a sampler.',
      anyOf: [
        {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: [
                'always_on',
                'always_off',
                'traceidratio',
                'parentbased_always_on',
                'parentbased_always_off',
                'parentbased_traceidratio'
              ]
            },
            options: {
              type: 'object',
              description: 'Options for the sampler, for instance { "ratio": 0.1 } for the ratio based ones.',
              additionalProperties: true
            }
          },
          required: ['type'],
          additionalProperties: false
        },
        {
          type: 'object',
          description:
            'A module exporting a sampler, or a factory which receives the options and returns one. A relative path is resolved against the application directory.',
          properties: {
            package: { type: 'string' },
            exportName: { type: 'string' },
            options: {
              type: 'object',
              additionalProperties: true
            }
          },
          required: ['package'],
          additionalProperties: false
        }
      ]
    }
  },
  required: ['applicationName'],
  additionalProperties: false
}

export const policies = {
  type: 'object',
  properties: {
    deny: {
      type: 'object',
      patternProperties: {
        '^.*$': {
          oneOf: [
            { type: 'string' },
            {
              type: 'array',
              items: {
                type: 'string'
              },
              minItems: 1
            }
          ]
        }
      }
    }
  },
  required: ['deny'],
  additionalProperties: false
}

export const compileCache = {
  anyOf: [
    { type: 'boolean' },
    {
      type: 'object',
      properties: {
        enabled: {
          type: 'boolean',
          default: true,
          description: 'Enable Node.js module compile cache for faster startup'
        },
        directory: {
          type: 'string',
          description: 'Directory to store compile cache. Defaults to .plt/compile-cache in app root'
        },
        awaitFirstWorker: {
          type: 'boolean',
          description: 'Wait for the first worker to start before starting the remaining workers'
        }
      },
      additionalProperties: false
    }
  ]
}

export const application = {
  type: 'object',
  anyOf: [
    { required: ['id', 'path'] },
    { required: ['id', 'url'] }
  ],
  properties: {
    id: {
      type: 'string'
    },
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
    path: {
      type: 'string',
      // This is required for the resolve command to allow empty paths after environment variable replacement
      allowEmptyPaths: true,
      resolvePath: true
    },
    config: {
      // Entries carry an inline ApplicationDefinition here — the object a capability factory
      // returns — where the legacy format carried a path to a configuration file. The union is transitional and
      // narrows to the object alone when the legacy reader leaves foundation; it is listed for the
      // schema audit rather than left to be rediscovered.
      anyOf: [{ type: 'string' }, { type: 'object' }]
    },
    url: {
      type: 'string'
    },
    module: {
      type: 'string'
    },
    gitBranch: {
      type: 'string',
      default: 'main'
    },
    reuseTcpPorts: {
      type: 'boolean',
      default: true
    },
    workers: {
      anyOf: [
        { type: 'integer', minimum: 1 },
        { type: 'string' },
        {
          type: 'object',
          properties: {
            static: { type: 'integer', minimum: 1 },
            dynamic: { type: 'boolean' },
            initial: { type: 'integer', minimum: 1 },
            minimum: { type: 'integer', minimum: 1 },
            maximum: { type: 'integer', minimum: 0 },
            priority: { type: 'number' },
            eluThreshold: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
            heapThresholdMb: { type: 'number', exclusiveMinimum: 0 }
          },
          additionalProperties: false
        }
      ]
    },
    health: { ...healthWithoutDefaults },
    restartOnError: {
      description:
        'Overrides the runtime-level restartOnError for this application. Set to false or 0 to never restart the application when it crashes, a positive number to wait that amount of milliseconds between restarts, or true to use the default delay.',
      anyOf: [
        { type: 'boolean' },
        {
          type: 'number',
          minimum: 0
        }
      ]
    },
    dependencies: {
      type: 'array',
      items: {
        type: 'string'
      },
      default: []
    },
    arguments: {
      type: 'array',
      items: {
        type: 'string'
      }
    },
    env,
    envfile: {
      type: 'string'
    },
    sourceMaps: {
      type: 'boolean'
    },
    nodeModulesSourceMaps: {
      type: 'array',
      items: { type: 'string' }
    },
    packageManager: {
      type: 'string',
      enum: ['npm', 'pnpm', 'yarn']
    },
    preload,
    nodeOptions: {
      type: 'string'
    },
    execArgv: {
      type: 'array',
      items: {
        type: 'string'
      }
    },
    permissions: {
      type: 'object',
      properties: {
        fs: {
          type: 'object',
          properties: {
            read: {
              type: 'array',
              items: {
                type: 'string'
              }
            },
            write: {
              type: 'array',
              items: {
                type: 'string'
              }
            }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    tracing: {
      type: 'object',
      properties: {
        instrumentations: {
          type: 'array',
          description: 'An array of instrumentations loaded if tracing is enabled',
          items: {
            oneOf: [
              {
                type: 'string'
              },
              {
                type: 'object',
                properties: {
                  package: {
                    type: 'string'
                  },
                  exportName: {
                    type: 'string'
                  },
                  options: {
                    type: 'object',
                    additionalProperties: true
                  }
                },
                required: ['package']
              }
            ]
          }
        }
      }
    },
    compileCache,
    management: {
      anyOf: [
        { type: 'boolean' },
        {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', default: true },
            operations: {
              type: 'array',
              items: { type: 'string' }
            }
          },
          additionalProperties: false
        }
      ]
    }
  }
}

export const applications = {
  type: 'array',
  items: application
}

export const runtimeProperties = {
  $schema: {
    type: 'string'
  },
  preload,
  extensions,
  basePath: {
    type: 'string'
  },
  autoload: {
    type: 'object',
    additionalProperties: false,
    required: ['path'],
    properties: {
      path: {
        type: 'string',
        resolvePath: true
      },
      exclude: {
        type: 'array',
        default: [],
        items: {
          type: 'string'
        }
      },
      mappings: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: omitProperties(applications.items.properties, ['path', 'url', 'gitBranch', 'module'])
        }
      }
    }
  },
  applications,
  services: applications,
  web: applications,
  workers: { ...workers },
  workersRestartDelay: {
    anyOf: [
      {
        type: 'number',
        minimum: 0
      },
      { type: 'string' }
    ],
    default: 0
  },
  logger,
  reuseTcpPorts: {
    type: 'boolean',
    default: true
  },
  startTimeout: {
    default: 30000,
    type: 'number',
    minimum: 0
  },
  restartOnError: {
    default: true,
    anyOf: [
      { type: 'boolean' },
      {
        type: 'number',
        minimum: 0
      }
    ]
  },
  exitOnUnhandledErrors: {
    default: true,
    anyOf: [{ type: 'boolean' }, { type: 'number' }]
  },
  gracefulShutdown: {
    type: 'object',
    properties: {
      runtime: {
        anyOf: [
          {
            type: 'number',
            minimum: 1
          },
          { type: 'string' }
        ],
        default: 30000
      },
      application: {
        anyOf: [
          {
            type: 'number',
            minimum: 1
          },
          { type: 'string' }
        ],
        default: 10000
      },
      closeConnections: {
        type: 'boolean',
        default: true,
        description: 'Add Connection: close header to HTTP responses during graceful shutdown'
      }
    },
    default: {},
    required: ['runtime', 'application'],
    additionalProperties: false
  },
  health,
  healthProbes: {
    anyOf: [
      { type: 'boolean' },
      { type: 'string' },
      {
        type: 'object',
        properties: {
          enabled: {
            anyOf: [
              {
                type: 'boolean'
              },
              {
                type: 'string'
              }
            ]
          },
          hostname: { type: 'string' },
          port: {
            anyOf: [{ type: 'integer' }, { type: 'string' }]
          },
          readiness: healthProbeEndpoint,
          liveness: healthProbeEndpoint
        },
        additionalProperties: false
      }
    ],
    default: true
  },
  undici: {
    type: 'object',
    properties: {
      agentOptions: {
        type: 'object',
        additionalProperties: true
      },
      interceptors: {
        anyOf: [
          {
            type: 'array',
            items: undiciInterceptor
          },
          {
            type: 'object',
            properties: {
              Client: {
                type: 'array',
                items: undiciInterceptor
              },
              Pool: {
                type: 'array',
                items: undiciInterceptor
              },
              Agent: {
                type: 'array',
                items: undiciInterceptor
              }
            }
          }
        ]
      }
    }
  },
  httpCache: {
    oneOf: [
      {
        type: 'boolean'
      },
      {
        type: 'object',
        properties: {
          store: {
            type: 'string'
          },
          methods: {
            type: 'array',
            items: {
              type: 'string'
            },
            default: ['GET', 'HEAD'],
            minItems: 1
          },
          cacheTagsHeader: {
            type: 'string'
          },
          maxSize: {
            type: 'integer'
          },
          maxEntrySize: {
            type: 'integer'
          },
          maxCount: {
            type: 'integer'
          },
          origins: {
            type: 'array',
            items: {
              type: 'string'
            },
            description:
              'Whitelist of origins to cache. Supports exact strings and regex patterns (e.g., "/https:\\\\/\\\\/.*\\\\.example\\\\.com/").'
          },
          cacheByDefault: {
            type: 'integer',
            description: 'Default cache duration in seconds for responses without explicit expiration headers.'
          },
          type: {
            type: 'string',
            enum: ['shared', 'private'],
            default: 'shared',
            description: 'Cache type. "shared" caches may be shared between users, "private" caches are user-specific.'
          }
        }
      }
    ]
  },
  watch: {
    anyOf: [
      {
        type: 'boolean'
      },
      {
        type: 'string'
      }
    ]
  },
  managementApi: {
    anyOf: [
      { type: 'boolean' },
      { type: 'string' },
      {
        type: 'object',
        properties: {
          logs: {
            type: 'object',
            properties: {
              maxSize: {
                type: 'number',
                minimum: 5,
                default: 200
              }
            },
            additionalProperties: false
          },
          socket: {
            type: 'string',
            description:
              'Custom path for the control socket. If not specified, uses the default platform-specific location.'
          }
        },
        additionalProperties: false
      }
    ],
    default: true
  },
  management: {
    anyOf: [
      { type: 'boolean' },
      {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', default: true },
          operations: {
            type: 'array',
            items: { type: 'string' }
          }
        },
        additionalProperties: false
      }
    ]
  },
  metrics: {
    anyOf: [
      { type: 'boolean' },
      {
        type: 'object',
        properties: {
          port: {
            anyOf: [{ type: 'integer' }, { type: 'string' }]
          },
          enabled: {
            anyOf: [
              {
                type: 'boolean'
              },
              {
                type: 'string'
              }
            ]
          },
          hostname: { type: 'string' },
          endpoint: { type: 'string' },
          https: server.properties.https,
          auth: {
            type: 'object',
            properties: {
              username: { type: 'string' },
              password: { type: 'string' }
            },
            additionalProperties: false,
            required: ['username', 'password']
          },
          labels: {
            type: 'object',
            additionalProperties: { type: 'string' }
          },
          applicationLabel: {
            type: 'string',
            default: 'applicationId',
            description:
              'The label name to use for the application identifier in metrics (e.g., applicationId, serviceId)'
          },
          httpClientMetrics: {
            anyOf: [{ type: 'boolean' }, { type: 'string' }],
            default: false,
            description: 'Enable outgoing HTTP client request duration metrics'
          },
          aggregateWorkers: {
            anyOf: [{ type: 'boolean' }, { type: 'string' }],
            description:
              'Merge the metrics of all the workers of each application into a single set of series without the workerId label. Summaries are still reported per worker. Defaults to false.'
          },
          readiness: healthProbeEndpoint,
          liveness: healthProbeEndpoint,
          healthChecksTimeouts: {
            anyOf: [{ type: 'integer' }, { type: 'string' }],
            default: 5000,
            deprecated: true,
            description: 'Deprecated. Health probe timeout configuration is no longer used.'
          },
          plugins: {
            type: 'array',
            items: {
              anyOf: [
                {
                  type: 'string',
                  resolvePath: true
                }
              ]
            }
          },
          timeout: {
            anyOf: [{ type: 'integer' }, { type: 'string' }],
            default: 10000
          },
          otlpExporter: {
            type: 'object',
            description: 'Configuration for exporting metrics to an OTLP endpoint',
            properties: {
              enabled: {
                anyOf: [{ type: 'boolean' }, { type: 'string' }],
                description: 'Enable or disable OTLP metrics export'
              },
              endpoint: {
                type: 'string',
                description: 'OTLP endpoint URL (e.g., http://collector:4318/v1/metrics)'
              },
              interval: {
                anyOf: [{ type: 'integer' }, { type: 'string' }],
                default: 60000,
                description: 'Interval in milliseconds between metric pushes'
              },
              headers: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description: 'Additional HTTP headers for authentication'
              },
              serviceName: {
                type: 'string',
                description: 'Service name for OTLP resource attributes'
              },
              serviceVersion: {
                type: 'string',
                description: 'Service version for OTLP resource attributes'
              }
            },
            required: ['endpoint'],
            additionalProperties: false
          },
          opentelemetry: {
            type: 'object',
            description: 'Configuration for forwarding user OpenTelemetry metrics to an OTLP endpoint',
            properties: {
              enabled: {
                anyOf: [{ type: 'boolean' }, { type: 'string' }],
                description: 'Enable or disable OpenTelemetry metrics forwarding'
              },
              endpoint: {
                type: 'string',
                description: 'OTLP metrics endpoint URL (e.g., http://collector:4318/v1/metrics)'
              },
              interval: {
                anyOf: [{ type: 'integer' }, { type: 'string' }],
                default: 60000,
                description: 'Interval in milliseconds between metric forwards'
              },
              headers: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description: 'Additional HTTP headers for authentication'
              }
            },
            required: ['endpoint'],
            additionalProperties: false
          },
          httpCustomLabels: {
            type: 'array',
            description:
              'Custom labels to add to HTTP metrics (http_request_all_duration_seconds). Each label extracts its value from an HTTP request header.',
            items: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'The label name to use in metrics'
                },
                header: {
                  type: 'string',
                  description: 'The HTTP request header to extract the value from'
                },
                default: {
                  type: 'string',
                  description: 'Default value when header is missing (defaults to "unknown")'
                }
              },
              required: ['name', 'header'],
              additionalProperties: false
            }
          }
        },
        additionalProperties: false
      }
    ],
    default: false
  },
  tracing,
  inspectorOptions: {
    type: 'object',
    properties: {
      host: {
        type: 'string'
      },
      port: {
        type: 'number'
      },
      breakFirstLine: {
        type: 'boolean'
      },
      watchDisabled: {
        type: 'boolean'
      }
    }
  },
  applicationTimeout: {
    anyOf: [
      {
        type: 'number',
        minimum: 1
      },
      { type: 'string' }
    ],
    default: 300000 // 5 minutes
  },
  loadBalancing: {
    type: 'string',
    enum: ['round-robin', 'least-inflight'],
    default: 'round-robin'
  },
  startupConcurrency: {
    anyOf: [
      {
        type: 'number',
        minimum: 1
      },
      { type: 'string' }
    ]
  },
  messagingTimeout: {
    anyOf: [
      {
        type: 'number',
        minimum: 1
      },
      { type: 'string' }
    ],
    default: 30000 // 5 minutes
  },
  resolvedApplicationsBasePath: {
    type: 'string',
    default: 'external'
  },
  env,
  envfile: {
    type: 'string'
  },
  strictEnv: {
    anyOf: [{ type: 'boolean' }, { type: 'string' }],
    description:
      'When set to true, the configuration loading fails if a {PLT_*} placeholder references an environment variable which is not set. When set to "warn", a warning listing the missing variables is logged but the placeholders are still replaced with an empty string. Defaults to false.'
  },
  sourceMaps: {
    type: 'boolean',
    default: false
  },
  nodeModulesSourceMaps: {
    type: 'array',
    items: { type: 'string' },
    default: []
  },
  policies,
  compileCache: {
    ...compileCache,
    default: true
  }
}

/*
  The names the generated types carry.

  `json-schema-to-typescript` hoists a subschema that has a `title` into an interface of that name
  and inlines one that does not, so without this every capability's `config.d.ts` spells `health` as
  an anonymous object literal -- eighteen copies of the same shape, none of which a person can name
  in their own code. With it, the document, the editor and the generated types use one vocabulary.

  Assigned here rather than written at each site because several of these objects are copies of
  another: the application `health` is the runtime `health` with its defaults removed, and a `title`
  written into the shared literal would name both the same thing. Assignment also keeps the table
  readable as a table, which is what it is.

  A `title` is annotation only -- AJV ignores it -- so this changes what is generated and nothing
  about what validates.
*/
workers.anyOf[2].title = 'WorkersOptions'
extension.anyOf[1].title = 'ExtensionEntry'
compileCache.anyOf[1].title = 'CompileCacheOptions'
watch.title = 'WatchOptions'
logger.title = 'AppLoggerOptions'
server.title = 'AppServerOptions'
server.properties.https.title = 'HttpsOptions'
health.title = 'HealthOptions'
tracing.title = 'TelemetryOptions'

/*
  Titled for the capability schemas, which list one application entry and generate it in full.

  The runtime's own schema does not get the benefit: it lists three -- `applications` and the legacy
  aliases `services` and `web` -- and the pinned generator, handed three copies of one 24-property
  object, gives up and emits `{ [k: string]: unknown }` for all three. Two copies generate
  correctly; three do not. Its next major fixes this, and a `$ref` for the aliases works there too,
  but that release is hours old and this repository will not install a package that new. So the
  runtime entry and the four option types nested in it stay anonymous for now, recorded in
  `scripts/check-blocks.mjs` rather than worked around.
*/
application.title = 'ApplicationEntry'

application.properties.health.title = 'ApplicationHealthOptions'
application.properties.workers.anyOf[2].title = 'ApplicationWorkersOptions'
application.properties.permissions.title = 'PermissionsOptions'
application.properties.tracing.title = 'ApplicationTelemetryOverrides'

runtimeProperties.autoload.properties.mappings.additionalProperties.title = 'ApplicationEntryOverrides'
runtimeProperties.gracefulShutdown.title = 'GracefulShutdownOptions'
runtimeProperties.healthProbes.anyOf[2].title = 'HealthProbesOptions'
runtimeProperties.undici.title = 'UndiciOptions'
runtimeProperties.httpCache.oneOf[1].title = 'HttpCacheOptions'
runtimeProperties.managementApi.anyOf[2].title = 'ManagementApiOptions'
runtimeProperties.metrics.anyOf[1].title = 'MetricsOptions'

export const runtimeUnwrappablePropertiesList = [
  '$schema',
  'entrypoint',
  'server',
  'applications',
  'application',
  'autoload',
  'applications',
  'web',
  'resolvedApplicationsBasePath'
]

export const applicationsUnwrappablePropertiesList = [
  'id',
  'enabled',
  'path',
  'config',
  'url',
  'module',
  'gitBranch',
  'dependencies',
  'management'
]

export const wrappedRuntimeProperties = omitProperties(runtimeProperties, runtimeUnwrappablePropertiesList)
export const wrappedApplicationProperties = omitProperties(
  application.properties,
  applicationsUnwrappablePropertiesList
)

wrappedRuntimeProperties.application = {
  type: 'object',
  properties: wrappedApplicationProperties,
  additionalProperties: false
}

export const wrappedRuntime = {
  type: 'object',
  properties: wrappedRuntimeProperties,
  additionalProperties: false
}

export const schemaComponents = {
  env,
  workers,
  preload,
  extensions,
  watch,
  cors,
  logger,
  server,
  fastifyServer,
  undiciInterceptor,
  health,
  healthWithoutDefaults,
  openTelemetryExporter,
  tracing,
  policies,
  compileCache,
  applications,
  runtimeProperties,
  wrappedRuntimeProperties,
  wrappedRuntime
}
