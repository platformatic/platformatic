import { SpanKind } from '@opentelemetry/api'
import { deepEqual, equal, ok } from 'node:assert'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { request } from 'undici'
import { createRuntime, prepareRuntime, setFixturesDir, startRuntime } from '../../basic/test/helper.js'
import { findParentSpan, findSpanWithParentWithId, parseNDJson } from './helper.js'

setFixturesDir(resolve(import.meta.dirname, './fixtures'))

async function getSpans (spanPaths) {
  const spans = await parseNDJson(spanPaths)
  return spans
}
const getAttributesForResource = resource => {
  return resource._rawAttributes.reduce((acc, attr) => {
    acc[attr[0]] = attr[1]
    return acc
  }, {})
}

const containsAttributeWithValue = (resource, key, value) => {
  const attributes = getAttributesForResource(resource)
  if (!attributes) {
    return false
  }
  if (attributes[key] === value) {
    return true
  }
  return false
}

test('configure telemetry correctly with a node app', async t => {
  const app = await createRuntime(t, 'node-api-with-telemetry', false, false, 'watt.config.mjs')
  const { url, root } = app
  const spansPath = join(root, 'spans.log')

  // Test request
  const { statusCode } = await request(`${url}/test`, {
    method: 'GET'
  })
  equal(statusCode, 200)
  await sleep(500)
  const spans = await getSpans(spansPath)

  equal(spans.length, 1)

  const [span] = spans
  equal(span.kind, SpanKind.SERVER)
  equal(span.attributes['http.request.method'], 'GET')
  equal(span.attributes['url.scheme'], 'http')
  equal(span.attributes['url.path'], '/test')

  const resourceAttributes = getAttributesForResource(span.resource)
  deepEqual(resourceAttributes['service.name'], 'test-service-api')
})

test('configure telemetry correctly with a express app', async t => {
  const app = await createRuntime(t, 'express-api-with-telemetry', false, false, 'watt.config.mjs')
  const { url, root } = app
  const spansPath = join(root, 'spans.log')

  // Test request to add http metrics
  const { statusCode } = await request(`${url}/test`, {
    method: 'GET'
  })
  equal(statusCode, 200)
  await sleep(500)
  const spans = await getSpans(spansPath)

  equal(spans.length, 1)

  const [span] = spans
  equal(span.kind, SpanKind.SERVER)
  equal(span.attributes['http.request.method'], 'GET')
  equal(span.attributes['url.scheme'], 'http')
  equal(span.attributes['url.path'], '/test')

  const resourceAttributes = getAttributesForResource(span.resource)
  deepEqual(resourceAttributes['service.name'], 'test-service-api')
})

test('configure telemetry correctly with a gateway + node app', async t => {
  const app = await createRuntime(t, 'composer-node', false, false, 'watt.config.mjs')
  const { url, root } = app
  const spansPath = join(root, 'spans.log')

  // Test request to add http metrics
  const { statusCode } = await request(`${url}/node`, {
    method: 'GET'
  })
  equal(statusCode, 200)
  await sleep(500)
  const spans = await getSpans(spansPath)

  // We can have spurious span (like the one from the composr to applications) so we need to filter
  // the one for the actual call
  const spanGatewayServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-composer')
    }
    return false
  })

  const spanGatewayClient = spans.find(span => {
    if (span.kind === SpanKind.CLIENT) {
      return (
        containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-composer') &&
        span.attributes['url.full'] === 'http://node.plt.local/node'
      )
    }
    return false
  })

  const spanNodeServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-node')
    }
    return false
  })

  // They have to share the same traceId
  const traceId = spanGatewayServer.traceId
  equal(spanGatewayClient.traceId, traceId)
  equal(spanNodeServer.traceId, traceId)

  // The parent-child relationships are correct
  equal(spanGatewayServer.id, spanGatewayClient.parentSpanContext.spanId)
  equal(spanGatewayClient.id, spanNodeServer.parentSpanContext.spanId)
})

test('configure telemetry correctly with a gateway + node + fastify', async t => {
  // gateway -> fastify -> node
  const app = await createRuntime(t, 'composer-node-fastify', false, true, 'watt.config.mjs')
  const { url, root } = app
  const spansPath = join(root, 'spans.log')

  // Test request to add http metrics
  const { statusCode } = await request(`${url}/fastify/node`, {
    method: 'GET'
  })
  equal(statusCode, 200)
  await sleep(500)
  const spans = await getSpans(spansPath)

  const spanGatewayServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-composer')
    }
    return false
  })

  const traceId = spanGatewayServer.traceId

  const spanGatewayClient = spans.find(span => {
    if (span.kind === SpanKind.CLIENT) {
      return (
        containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-composer') &&
        span.attributes['url.full'] === 'http://fastify.plt.local/fastify/node' &&
        span.traceId === traceId
      )
    }
    return false
  })

  const spanFastifyServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return (
        containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-fastify') && span.traceId === traceId
      )
    }
    return false
  })

  const spanNodeServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-node') && span.traceId === traceId
    }
    return false
  })

  // Find spanFastifyClient by looking for the actual parent of spanNodeServer
  // This is needed because there might be multiple CLIENT spans from the same service
  // (e.g., from both HttpInstrumentation and UndiciInstrumentation)
  const spanFastifyClient = spans.find(span => {
    if (span.kind === SpanKind.CLIENT) {
      return (
        containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-fastify') &&
        span.id === spanNodeServer.parentSpanContext.spanId &&
        span.traceId === traceId
      )
    }
    return false
  })

  // check the spans chain
  equal(spanGatewayClient.traceId, traceId)
  equal(spanGatewayClient.parentSpanContext.spanId, spanGatewayServer.id)

  equal(spanFastifyServer.traceId, traceId)
  equal(spanFastifyServer.parentSpanContext.spanId, spanGatewayClient.id)

  equal(spanFastifyClient.traceId, traceId)
  equal(spanFastifyClient.parentSpanContext.spanId, spanFastifyServer.id)

  equal(spanNodeServer.traceId, traceId)
  equal(spanNodeServer.parentSpanContext.spanId, spanFastifyClient.id)
})

// The mesh hooks trace the calls between applications, so the undici instrumentation must not trace them again
test('creates a single client span for a call between applications', async t => {
  const app = await createRuntime(t, 'composer-node-fastify', false, true, 'watt.config.mjs')
  const { url, root } = app

  const { statusCode } = await request(`${url}/fastify/node`, {
    method: 'GET'
  })
  equal(statusCode, 200)
  await sleep(500)
  const spans = await getSpans(join(root, 'spans.log'))

  const clientSpans = spans.filter(span => {
    return span.kind === SpanKind.CLIENT && span.attributes['url.full'] === 'http://node.plt.local/'
  })
  equal(clientSpans.length, 1)

  const spanNodeServer = spans.find(span => {
    return span.kind === SpanKind.SERVER && containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-node')
  })
  equal(spanNodeServer.parentSpanContext.spanId, clientSpans[0].id)
})

for (const applicationId of ['service', 'db']) {
  test(`propagates mesh spans from ${applicationId} fetch without duplicating gateway spans`, async t => {
    const { url, root } = await createRuntime(t, 'service-mesh', false, true)
    const traceId = '12345678901234567890123456789012'
    const { statusCode, body } = await request(`${url}/${applicationId}/call`, {
      headers: { traceparent: `00-${traceId}-1234567890123456-01` }
    })
    equal(statusCode, 200)
    const response = await body.json()
    await sleep(500)
    const spans = await getSpans(join(root, 'spans.log'))

    // Both hops need exactly one client span, with the downstream server as its child.
    const requestSpans = spans.filter(span => span.traceId === traceId)
    const gatewayClients = requestSpans.filter(span => {
      return span.kind === SpanKind.CLIENT &&
        containsAttributeWithValue(span.resource, 'service.name', 'service-mesh-gateway')
    })
    const applicationClients = requestSpans.filter(span => {
      return span.kind === SpanKind.CLIENT &&
        containsAttributeWithValue(span.resource, 'service.name', `service-mesh-${applicationId}`)
    })
    equal(gatewayClients.length, 1)
    equal(applicationClients.length, 1)
    equal(requestSpans.length, 5)

    const gatewayServer = requestSpans.find(span => {
      return span.kind === SpanKind.SERVER &&
        containsAttributeWithValue(span.resource, 'service.name', 'service-mesh-gateway')
    })
    const applicationServer = requestSpans.find(span => {
      return span.kind === SpanKind.SERVER &&
        containsAttributeWithValue(span.resource, 'service.name', `service-mesh-${applicationId}`)
    })
    const targetServer = requestSpans.find(span => {
      return span.kind === SpanKind.SERVER &&
        containsAttributeWithValue(span.resource, 'service.name', 'service-mesh-target')
    })
    equal(gatewayClients[0].parentSpanContext.spanId, gatewayServer.id)
    equal(applicationServer.parentSpanContext.spanId, gatewayClients[0].id)
    equal(applicationClients[0].parentSpanContext.spanId, applicationServer.id)
    equal(targetServer.parentSpanContext.spanId, applicationClients[0].id)
    equal(response.traceparent, `00-${traceId}-${applicationClients[0].id}-01`)
  })
}

test('configure telemetry correctly with a gateway + next', async t => {
  // gateway -> next -> fastify
  //                  -> node (via http)
  //
  // We need to be in production mode to be in the same runtime
  const { runtime, root } = await prepareRuntime(t, 'composer-next-node-fastify', true, 'watt.config.mjs')

  // build next
  const cliPath = join(import.meta.dirname, '../../wattpm', 'bin/cli.js')
  const { execa } = await import('execa')
  await execa('node', [cliPath, 'build'], {
    cwd: root
  })

  const url = await startRuntime(t, runtime, false)

  const spansPath = join(root, 'spans.log')

  const { statusCode } = await request(`${url}/next`, {
    method: 'GET'
  })
  equal(statusCode, 200)

  await sleep(500)
  const spans = await getSpans(spansPath)

  // Check that all the spans are part of the same trace. The provider is global, so Next.js reports
  // its own spans too, some of them outside of the request trace.
  const ownSpans = spans.filter(span => span.instrumentationScope.name !== 'next.js')
  const traceId = ownSpans[0].traceId
  for (const span of ownSpans) {
    equal(span.traceId, traceId)
  }

  const spanGatewayServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-composer')
    }
    return false
  })

  const spanGatewayClient = spans.find(span => {
    if (span.kind === SpanKind.CLIENT) {
      return (
        containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-composer') &&
        span.attributes['url.full'] === 'http://next.plt.local/next' &&
        span.traceId === traceId
      )
    }
    return false
  })

  // Next also produces some "type 0" internal spans, that are not relevant for this test
  // so we start from the last ones (node and fastify server span) and go backward
  // back to the gateway one
  const spanNodeServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-node') && span.traceId === traceId
    }
    return false
  })
  const spanNextClientNode = findParentSpan(spans, spanNodeServer, SpanKind.CLIENT, 'GET http://node.plt.local/')
  ok(!!spanNextClientNode)
  const spanNextServer = findSpanWithParentWithId(spans, spanNextClientNode, spanGatewayClient.id)
  equal(spanNextClientNode.traceId, traceId)
  equal(spanNextServer.traceId, traceId)

  const spanFastifyServer = spans.find(span => {
    if (span.kind === SpanKind.SERVER) {
      return (
        containsAttributeWithValue(span.resource, 'service.name', 'test-runtime-fastify') && span.traceId === traceId
      )
    }
    return false
  })
  const spanNextClientFastify = findParentSpan(
    spans,
    spanFastifyServer,
    SpanKind.CLIENT,
    'GET http://fastify.plt.local/'
  )
  const spanNextServer2 = findSpanWithParentWithId(spans, spanNextClientFastify, spanGatewayClient.id)
  equal(spanNextServer.id, spanNextServer2.id) // Must be the same span
  equal(spanNextClientNode.traceId, traceId)
  equal(spanNextServer.traceId, traceId)

  // check the spans chain back from next to gateway call
  equal(spanNextServer.parentSpanContext.spanId, spanGatewayClient.id)
  equal(spanGatewayClient.parentSpanContext.spanId, spanGatewayServer.id)
  equal(spanGatewayClient.traceId, traceId)
})

test('configure telemetry correctly with a express app and additional express instrumentation', async t => {
  const app = await createRuntime(t, 'express-api-with-additional-instrumenters', false, true, 'watt.config.mjs')
  const { url, root } = app
  const spansPath = join(root, 'spans.log')

  // Test request to add http metrics
  const { statusCode } = await request(`${url}/test`, {
    method: 'GET'
  })
  equal(statusCode, 200)
  await sleep(500)

  const spans = await getSpans(spansPath)
  const expressSpans = spans.filter(span => span.instrumentationScope.name === '@opentelemetry/instrumentation-express')
  const httpSpans = spans.filter(span => span.instrumentationScope.name === '@opentelemetry/instrumentation-http')

  // we just check that we have spans from the additiona instrumentation and all the spans are on the smae trace:
  equal(httpSpans.length, 1)
  equal(expressSpans.length, 4)

  const traceId = spans[0].traceId

  // All spans should be part of the same trace
  for (const span of spans) {
    equal(span.traceId, traceId)
  }
})

test('configure telemetry correctly with a ESM express app and additional express instrumentation', async t => {
  const app = await createRuntime(t, 'express-api-with-additional-instrumenters-esm', false, true, 'watt.config.mjs')
  const { url, root } = app
  const spansPath = join(root, 'spans.log')

  // Test request to add http metrics
  const { statusCode } = await request(`${url}/test`, {
    method: 'GET'
  })
  equal(statusCode, 200)
  await sleep(500)

  const spans = await getSpans(spansPath)
  const expressSpans = spans.filter(span => span.instrumentationScope.name === '@opentelemetry/instrumentation-express')
  const httpSpans = spans.filter(span => span.instrumentationScope.name === '@opentelemetry/instrumentation-http')

  // we just check that we have spans from the additiona instrumentation and all the spans are on the smae trace:
  equal(httpSpans.length, 1)
  equal(expressSpans.length, 4)

  const traceId = spans[0].traceId

  // All spans should be part of the same trace
  for (const span of spans) {
    equal(span.traceId, traceId)
  }
})
