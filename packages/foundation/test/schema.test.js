import { deepEqual, strictEqual } from 'node:assert'
import Ajv from 'ajv'
import test from 'node:test'
import { fastifyServer, health, isEnabled, logger, omitProperties, overridableValue, removeDefaults, server } from '../index.js'

test('overridableValue - should create schema with anyOf and default', () => {
  const spec = { type: 'number', minimum: 0 }
  const defaultValue = 42
  const result = overridableValue(spec, defaultValue)

  deepEqual(result, {
    anyOf: [spec, { type: 'string' }],
    default: defaultValue
  })
})

test('overridableValue - should create schema with anyOf without default', () => {
  const spec = { type: 'boolean' }
  const result = overridableValue(spec)

  deepEqual(result, {
    anyOf: [spec, { type: 'string' }]
  })
})

test('removeDefaults - should remove default values from schema properties', () => {
  const schema = {
    properties: {
      name: { type: 'string', default: 'test' },
      age: { type: 'number', default: 18 },
      active: { type: 'boolean' }
    }
  }

  const result = removeDefaults(schema)

  deepEqual(result, {
    properties: {
      name: { type: 'string' },
      age: { type: 'number' },
      active: { type: 'boolean' }
    }
  })
})

test('omitProperties - should omit properties from object with array input', () => {
  const obj = { a: 1, b: 2, c: 3, d: 4 }
  const result = omitProperties(obj, ['b', 'd'])

  deepEqual(result, { a: 1, c: 3 })
})

test('omitProperties - should omit properties from object with string input', () => {
  const obj = { a: 1, b: 2, c: 3 }
  const result = omitProperties(obj, 'b')

  deepEqual(result, { a: 1, c: 3 })
})

test('omitProperties - should handle empty properties array', () => {
  const obj = { a: 1, b: 2, c: 3 }
  const result = omitProperties(obj, [])

  deepEqual(result, { a: 1, b: 2, c: 3 })
})

test('omitProperties - should handle non-existent properties', () => {
  const obj = { a: 1, b: 2 }
  const result = omitProperties(obj, ['c', 'd'])

  deepEqual(result, { a: 1, b: 2 })
})

test('server schema - hostname must not have a default value', () => {
  // If a default is set, ajv (configured with useDefaults: true) will inject it
  // into every config even when the user did not set a hostname. That silently
  // overrides whatever the underlying framework would pick as its default.
  strictEqual(server.properties.hostname.default, undefined)
})

test('server and fastifyServer agree on shared transport options', () => {
  /*
    They are separate object literals that happen to overlap: fastifyServer re-declares server's
    keys rather than composing with it, so a key added to one does not reach the other. That is how
    portAssignment came to be missing from service, db and gateway, leaving them with no way to run
    workers > 1 on a fixed port. Sharing the declaration is what keeps the two from drifting; this
    asserts they still do.
  */
  // keepAliveTimeout is capability-specific: Fastify explicitly defaults to
  // 5000ms, while other capabilities preserve their framework's default.
  const shared = Object.keys(server.properties).filter(key => key !== 'keepAliveTimeout' && key in fastifyServer.properties)

  // hostname is the only key both spell out, and it is spelled out identically.
  for (const key of shared) {
    deepEqual(fastifyServer.properties[key], server.properties[key], key)
  }

  strictEqual(shared.includes('portAssignment'), true)
})

test('keepAliveTimeout preserves capability-specific defaults', () => {
  strictEqual(server.properties.keepAliveTimeout.type, 'integer')
  strictEqual(server.properties.keepAliveTimeout.minimum, 0)
  strictEqual(server.properties.keepAliveTimeout.default, undefined)
  deepEqual(fastifyServer.properties.keepAliveTimeout, { type: 'integer', default: 5000 })
})

test('isEnabled - should enable when no value is set', () => {
  strictEqual(isEnabled(undefined, 'production'), true)
  strictEqual(isEnabled(undefined, 'development'), true)
})

test('isEnabled - should return a boolean as is', () => {
  strictEqual(isEnabled(true, 'production'), true)
  strictEqual(isEnabled(false, 'production'), false)
  strictEqual(isEnabled(false, 'development'), false)
})

test('isEnabled - should disable only for the "false" string', () => {
  strictEqual(isEnabled('false', 'production'), false)
  strictEqual(isEnabled('true', 'production'), true)
  strictEqual(isEnabled('', 'production'), true)
  strictEqual(isEnabled('anything', 'development'), true)
})

test('isEnabled - should resolve booleans by environment', () => {
  const enabled = { production: false, development: true }

  strictEqual(isEnabled(enabled, 'production'), false)
  strictEqual(isEnabled(enabled, 'development'), true)
})

test('isEnabled - should enable for an environment the object does not name', () => {
  strictEqual(isEnabled({ production: false }, 'development'), true)
  strictEqual(isEnabled({}, 'production'), true)
})

test('logger and health schemas - compile with Ajv\'s default strict mode with no warning', () => {
  const warnings = []
  const ajv = new Ajv({ allowUnionTypes: true, logger: { log () {}, warn: message => warnings.push(message), error () {} } })
  ajv.addKeyword('resolvePath')
  ajv.addKeyword('resolveModule')
  ajv.compile({ type: 'object', properties: { logger, health } })
  deepEqual(warnings, [])
})
