import httpProxy from '@fastify/http-proxy'
import { ensureLoggableError, loadModule } from '@platformatic/foundation'
import { getITC, getPrometheus } from '@platformatic/globals'
import fp from 'fastify-plugin'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { workerData } from 'node:worker_threads'
import { getGlobalDispatcher } from 'undici'
import { registerCompression, resolveCompression, sendCompressed } from './compression.js'
import { createDeduplicationHandler } from './deduplication/index.js'
import { InvalidCustomHandlerError, WsNoTcpUpstreamError } from './errors.js'
import { headersOverrideHandler, kHeadersOverride, prepareHeadersOverride } from './headers-override.js'
import { kGatewayProxyResponseHandler } from './symbols.js'
import { initMetrics } from './metrics.js'
import { withoutHopByHopHeaders } from './utils.js'
import { WsUpstreams } from './ws-upstreams.js'

const kProxyRoute = Symbol('plt.gateway.proxy.route')
const kProxiedUpstream = Symbol('plt.gateway.proxy.upstream')

const urlPattern = /^https?:\/\//

function isLocalApplication (application) {
  if (!application.origin) {
    return true
  }

  return application.origin.endsWith('.plt.local')
}

function isMeshUpstream (upstream) {
  try {
    return new URL(upstream).hostname.endsWith('.plt.local')
  } catch {
    return false
  }
}

function isWebSocketUpgrade (request) {
  return typeof request.headers.upgrade === 'string' && request.headers.upgrade.toLowerCase() === 'websocket'
}

async function resolveApplicationProxyParameters (application, root) {
  // Get meta information from the application, if any, to eventually hook up to a TCP port
  // Only fetch meta for local applications - remote applications won't be in the runtime
  let allMeta = {}
  const itc = isLocalApplication(application) ? getITC({ throwOnMissing: false }) : undefined
  if (itc) {
    allMeta = await itc.send('getApplicationMeta', application.id)
  }
  const meta = allMeta.gateway ?? allMeta.composer ?? { prefix: application.id }

  // If no prefix could be found, assume the application id
  let prefix = (application.proxy?.prefix ?? meta.prefix ?? application.id).replace(/(\/$)/g, '')
  let rewritePrefix = application.proxy?.rewritePrefix ?? ''
  let internalRewriteLocationHeader = true

  if (meta.wantsAbsoluteUrls) {
    const basePath = workerData.config.basePath

    // Strip the runtime basepath from the prefix when it comes from the application meta
    if (basePath && !application.proxy?.prefix && prefix.startsWith(basePath)) {
      prefix = prefix.substring(basePath.length)
    }

    // The rewritePrefix purposely ignores application.proxy?.prefix to let
    // the application always being able to configure their value
    if (!application.proxy?.rewritePrefix) {
      rewritePrefix = meta.prefix ?? application.id
      internalRewriteLocationHeader = false
    }
  }

  if (typeof application.proxy?.rewriteLocationHeader === 'boolean') {
    internalRewriteLocationHeader = application.proxy.rewriteLocationHeader
  }

  const require = createRequire(import.meta.filename)

  if (application.proxy?.custom) {
    const { path, options } = application.proxy.custom
    let custom = await loadModule(require, resolve(root, path))

    // When the module exports a function, it is used as a factory which receives
    // the options defined in the configuration and returns the hooks object.
    if (typeof custom === 'function') {
      custom = await custom(options ?? {})
    }

    application.proxy.custom = custom
  }

  if (application.proxy?.ws?.hooks) {
    const hooks = await loadModule(require, resolve(root, application.proxy.ws.hooks.path))
    application.proxy.ws.hooks = hooks
  }

  return {
    origin: application.origin,
    methods: application.proxy?.methods,
    routes: application.proxy?.routes,
    url: meta.url,
    prefix,
    rewritePrefix,
    internalRewriteLocationHeader,
    needsRootTrailingSlash: meta.needsRootTrailingSlash,
    needsRefererBasedRedirect: meta.needsRefererBasedRedirect,
    upstream: application.proxy?.upstream,
    headers: application.proxy?.headers,
    responseHeaders: application.proxy?.responseHeaders,
    ws: application.proxy?.ws,
    compression: application.proxy?.compression
  }
}

async function loadHandler (root, path) {
  if (!path) {
    return
  }

  const require = createRequire(import.meta.filename)
  const custom = await loadModule(require, resolve(root, path))
  if (typeof custom === 'function') {
    return custom
  }
  if (typeof custom?.handler === 'function') {
    return custom.handler
  }
  if (typeof custom?.default === 'function') {
    return custom.default
  }
}

function getCustomHandler (application, name) {
  const handler = application.proxy?.custom?.[name]
  if (handler !== undefined && typeof handler !== 'function') {
    throw new InvalidCustomHandlerError(name)
  }
  return handler
}

function defaultProxyHandler (_request, reply, destination, options) {
  return reply.from(destination, options)
}

// Returns the header changes of the configuration as [lower-case name, value] pairs, once
// per application, or null when there are none, so that a request pays nothing for them.
function headerChanges (changes) {
  const entries = Object.entries(changes ?? {})
  return entries.length > 0 ? entries.map(([name, value]) => [name.toLowerCase(), value]) : null
}

// Sets each header of `changes` (of headerChanges) on `headers`, or removes it when its
// value is null. Returns `headers`, changed in place.
function applyHeaders (headers, changes) {
  for (const [name, value] of changes) {
    if (value === null) {
      delete headers[name]
    } else {
      headers[name] = value
    }
  }

  return headers
}

// The headers of the upgrade request that the WebSocket client of the proxy sets itself,
// or that are hop-by-hop: forwarding them would break the handshake with the upstream.
const wsHandshakeHeaders = new Set([
  'connection',
  'content-length',
  'host',
  'http2-settings',
  'keep-alive',
  'proxy-connection',
  'te',
  'transfer-encoding',
  'upgrade'
])

let metrics

async function proxyPlugin (app, opts) {
  const meta = { proxies: {} }
  const hostnameLessProxies = []
  const root = opts.capability?.root ?? import.meta.dirname
  let wsUpstreams = null

  const compression = resolveCompression(opts.compression, opts.context?.isProduction ? 'production' : 'development')
  if (compression) {
    await registerCompression(app, compression)
  }

  const handler = await loadHandler(root, opts.handler)
  const wrappingHandler = await loadHandler(root, opts.wrappingHandler)

  for (const application of opts.applications) {
    if (!application.proxy) {
      // When a application defines no expose config at all
      // we assume a proxy exposed with a prefix equals to its id or meta.prefix
      if (application.proxy === false || application.openapi || application.graphql) {
        continue
      }
    }

    const parameters = await resolveApplicationProxyParameters(application, root)
    const {
      prefix,
      origin,
      url,
      routes,
      methods,
      rewritePrefix,
      internalRewriteLocationHeader,
      needsRootTrailingSlash,
      needsRefererBasedRedirect,
      ws
    } = parameters
    const requestHeaders = headerChanges(parameters.headers)
    const responseHeaders = headerChanges(parameters.responseHeaders)
    const compressResponses = compression !== null && parameters.compression !== false
    const send = compressResponses
      ? (request, reply, body) => sendCompressed(request, reply, body, compression)
      : (_request, reply, body) => reply.send(body)
    meta.proxies[application.id] = parameters

    const basePath = `/${prefix ?? ''}`.replaceAll(/\/+/g, '/').replace(/\/$/, '')
    const dispatcher = getGlobalDispatcher()

    let preRewrite = null

    if (needsRootTrailingSlash) {
      preRewrite = function preRewrite (url) {
        if (url === basePath) {
          url += '/'
        }

        return url
      }
    }

    /*
      Some frontends, like Astro (https://github.com/withastro/astro/issues/11445)
      generate invalid paths in development mode which ignore the basePath.
      In that case we try to properly redirect the browser by trying to understand the prefix
      from the Referer header.
    */
    if (needsRefererBasedRedirect) {
      app.addHook('preHandler', function refererBasedRedirectPreHandler (req, reply, done) {
        // If the URL is already targeted to the application, do nothing
        if (req.url.startsWith(basePath)) {
          done()
          return
        }

        // Use the referer to understand the desired intent
        const referer = req.headers.referer

        if (!referer) {
          done()
          return
        }

        const path = new URL(referer).pathname

        // If we have a match redirect
        if (path.startsWith(basePath)) {
          reply.redirect(`${basePath}${req.url}`, 308)
        }

        done()
      })
    }

    // Do not show proxied applications in Swagger
    if (!application.openapi) {
      app.addHook('onRoute', routeOptions => {
        if (routeOptions.config?.[kProxyRoute] && routeOptions.url.startsWith(basePath)) {
          routeOptions.schema ??= {}
          routeOptions.schema.hide = true
        }
      })
    }

    const toReplace = url
      ? new RegExp(
        url
          .replace(/127\.0\.0\.1/, 'localhost')
          .replace(/\[::\]/, 'localhost')
          .replace('http://', 'https?://')
      )
      : null

    if (!metrics) {
      const prometheus = getPrometheus({ throwOnMissing: false })
      metrics = initMetrics(prometheus)
    }

    const customGetUpstream = getCustomHandler(application, 'getUpstream')
    const customRewriteHeaders = getCustomHandler(application, 'rewriteHeaders')
    const customOnError = getCustomHandler(application, 'onError')
    const customWsRewriteRequestHeaders = getCustomHandler(application, 'wsRewriteRequestHeaders')
    const getHeadersOverride = getCustomHandler(application, 'getHeadersOverride')
    const customPreRewrite = getCustomHandler(application, 'preRewrite')
    const customPreValidation = getCustomHandler(application, 'preValidation')

    // A WebSocket upgrade to this application can never succeed: the resolved WS upstream
    // (see wsUpstream below) would be the virtual mesh origin, which the raw WebSocket
    // client used by @fastify/http-proxy cannot resolve, so the upgrade would hang.
    // The absence checks deliberately mirror the nullish semantics of the wsUpstream expression.
    const wsMeshOnly = isLocalApplication(application) && url == null && ws?.upstream == null && customGetUpstream == null

    let wsGuardPreHandler
    if (wsMeshOnly) {
      if (ws) {
        // The user explicitly configured proxy.ws for an application which cannot accept
        // WebSocket connections: warn at boot instead of letting the first upgrade fail.
        app.log.warn(
          `The "${application.id}" application has WebSocket options configured in "proxy.ws" but it does not expose a TCP server. WebSocket upgrades to this application will fail. Set "websocket": true on the application, make it listen on a TCP port (e.g. "useHttp": true), set "proxy.ws.upstream", or provide a custom "proxy.custom.getUpstream".`
        )
      }

      // @fastify/http-proxy dispatches WebSocket upgrades through the regular Fastify
      // router, so a route-level preHandler rejects the upgrade before any dial attempt.
      wsGuardPreHandler = function wsMeshOnlyGuard (request, reply, done) {
        if (isWebSocketUpgrade(request)) {
          done(new WsNoTcpUpstreamError(application.id))
          return
        }

        done()
      }
    }

    // For local applications exposing a TCP server ("useHttp" or "websocket" flags), resolve
    // the WebSocket upstream per connection instead of freezing the registration-time URL:
    // workers bind a new ephemeral port on every (re)start, so a static wsUpstream would
    // leave the gateway dialing a dead port after a crash or a restart. HTTP requests keep
    // being dispatched to the same upstream as before.
    let getUpstream = customGetUpstream
    let proxyRewritePrefix = rewritePrefix
    const wsTcpHandoff = isLocalApplication(application) && url != null && ws?.upstream == null && customGetUpstream == null
    if (wsTcpHandoff) {
      wsUpstreams ??= new WsUpstreams(app.log)
      wsUpstreams.track(application.id, url)

      const httpUpstream = application.proxy?.upstream ?? origin

      // Leaving the upstream undefined (see below) also disables the rewrite prefix
      // derivation @fastify/http-proxy performs on the upstream URL pathname:
      // replicate it so that HTTP requests keep being rewritten as before.
      if (!proxyRewritePrefix) {
        proxyRewritePrefix = new URL(httpUpstream).pathname
      }

      getUpstream = function tcpHandoffGetUpstream (request) {
        if (isWebSocketUpgrade(request)) {
          return wsUpstreams.get(application.id)
        }

        return httpUpstream
      }
    }

    // Record the destination getUpstream settles on. The span for the proxied
    // call is built in rewriteRequestHeaders, which @fastify/reply-from runs
    // after it has resolved the upstream, so the value is already there by then
    // and nothing has to call getUpstream a second time to find it out.
    if (getUpstream) {
      const resolveUpstream = getUpstream
      getUpstream = function recordingGetUpstream (request, base) {
        const resolved = resolveUpstream(request, base)
        request[kProxiedUpstream] = resolved
        return resolved
      }
    }

    // When getUpstream is provided, upstream must be undefined, otherwise the getUpstream will be ignored
    const upstream = getUpstream ? undefined : (application.proxy?.upstream ?? origin)
    const meshUpstream = upstream ? isMeshUpstream(upstream) : undefined

    let proxyHandler = handler
    if (opts.deduplication?.enabled === true || application.proxy?.deduplication?.enabled === true) {
      proxyHandler = await createDeduplicationHandler({
        app,
        application,
        baseConfig: opts.deduplication,
        overrideConfig: application.proxy?.deduplication,
        handler,
        metrics,
        root,
        send: compressResponses ? send : undefined
      })
    }

    // Wrappers receive the complete proxy path, including deduplication and native output policy.
    if (wrappingHandler) {
      const next = proxyHandler ?? defaultProxyHandler
      const context = { next, send }
      proxyHandler = wrappingHandler.bind(null, context)
    }

    const preHandler = []
    if (wsGuardPreHandler) {
      preHandler.push(wsGuardPreHandler)
    }

    if (getHeadersOverride) {
      if (!app.hasRequestDecorator(kHeadersOverride)) {
        app.decorateRequest(kHeadersOverride, null)
      }

      preHandler.push(prepareHeadersOverride.bind(null, getHeadersOverride))

      const next = proxyHandler ?? defaultProxyHandler
      proxyHandler = headersOverrideHandler.bind(null, next)
    }

    // Websocket links already counted in the activeWsConnections gauge.
    const wsConnections = new WeakSet()

    const proxyOptions = {
      prefix,
      rewritePrefix: proxyRewritePrefix,
      upstream,
      handler: proxyHandler,
      preRewrite: customPreRewrite ?? preRewrite,
      preValidation: customPreValidation,
      // false stops @fastify/http-proxy from registering its catch-all content
      // type parsers, which hand a custom getUpstream an unparsed stream.
      // Without this, supplying a preValidation hook that does nothing is the
      // only way to get them out of the way.
      proxyPayloads: application.proxy?.proxyPayloads,
      preHandler,

      websocket: true,
      // When getUpstream is provided and no explicit WebSocket upstream is configured,
      // leave wsUpstream undefined so that getUpstream is used to select the upstream per-connection
      wsUpstream: ws?.upstream ?? (getUpstream ? undefined : (url ?? origin)),
      wsReconnect: ws?.reconnect,
      wsBackpressureTimeout: ws?.backpressureTimeout === 'Infinity' ? Infinity : ws?.backpressureTimeout,
      wsHooks: {
        onConnect: (...args) => {
          // The gauge counts links, not callbacks. A proxied link is torn down
          // from both of its sockets, so onDisconnect can be delivered more
          // than once for the same connection, and an unguarded dec() would
          // walk the gauge below zero and keep going from there. Tracking the
          // source socket makes both sides idempotent; the WeakSet keeps no
          // socket alive on its own.
          const source = args[1]
          if (source && !wsConnections.has(source)) {
            wsConnections.add(source)
            metrics?.activeWsConnections?.inc()
          }
          ws?.hooks?.onConnect(...args)
        },
        onDisconnect: (...args) => {
          const source = args[1]
          if (source && wsConnections.delete(source)) {
            metrics?.activeWsConnections?.dec()
          }
          ws?.hooks?.onDisconnect(...args)
        },
        onReconnect: ws?.hooks?.onReconnect,
        onPong: ws?.hooks?.onPong,
        onIncomingMessage: ws?.hooks?.onIncomingMessage,
        onOutgoingMessage: ws?.hooks?.onOutgoingMessage
      },

      // @fastify/http-proxy forwards only the cookie of an upgrade request by default. Forward
      // the headers as the hooks left them and as proxy.headers changes them, like an HTTP request.
      // custom.wsRewriteRequestHeaders, when set, gets the result and has the last word.
      wsClientOptions: {
        rewriteRequestHeaders: (headers, request) => {
          const rewritten = { ...headers }
          for (const [name, value] of Object.entries(request.headers)) {
            if (!wsHandshakeHeaders.has(name) && !name.startsWith('sec-websocket-')) {
              rewritten[name] = value
            }
          }

          rewritten['x-forwarded-for'] = request.ip
          rewritten['x-forwarded-host'] = request.host
          rewritten['x-forwarded-proto'] = request.protocol

          if (requestHeaders) {
            applyHeaders(rewritten, requestHeaders)
          }

          // As for an HTTP request, the overrides of custom.getHeadersOverride go last.
          const overrides = request[kHeadersOverride]?.request
          if (overrides) {
            applyHeaders(rewritten, Object.entries(overrides))
          }

          return customWsRewriteRequestHeaders ? customWsRewriteRequestHeaders(rewritten, request) : rewritten
        }
      },

      undici: dispatcher,
      destroyAgent: false,
      config: {
        [kProxyRoute]: true
      },

      httpMethods: methods,
      routes,
      internalRewriteLocationHeader: false,
      replyOptions: {
        rewriteHeaders: (headers, request) => {
          let location = headers.location
          if (location) {
            if (toReplace) {
              location = location.replace(toReplace, '')
            }
            if (!urlPattern.test(location) && internalRewriteLocationHeader) {
              location = location.replace(rewritePrefix, prefix)
            }
            headers.location = location
          }

          if (responseHeaders) {
            applyHeaders(headers, responseHeaders)
          }

          if (customRewriteHeaders) {
            headers = customRewriteHeaders(headers, request) ?? headers
          }

          return headers
        },
        rewriteRequestHeaders: (request, headers) => {
          // Without a getUpstream the destination is the configured origin; with
          // one it is whatever that returned for this request. Naming the origin
          // in both cases makes a trace of a split deployment report a host the
          // request never reached.
          const targetUrl = `${request[kProxiedUpstream] ?? origin}${request.url}`
          const context = request.span?.context
          const { span, telemetryHeaders } = app.openTelemetry?.startHTTPSpanClient(
            targetUrl,
            request.method,
            context
          ) || { span: null, telemetryHeaders: {} }
          // We need to store the span in a different object
          // to correctly close it in the onResponse hook
          // Note that we have 2 spans:
          // - request.span: the span of the request to the proxy
          // - request.proxedCallSpan: the span of the request to the proxied application
          request.proxedCallSpan = span

          headers = {
            ...headers,
            ...telemetryHeaders,
            'x-forwarded-for': request.ip,
            'x-forwarded-host': request.host,
            'x-forwarded-proto': request.protocol
          }

          // An application in the runtime is asked for an uncompressed response: compressing it there
          // would be wasted when the gateway compresses it anyway, and it would prevent the gateway from
          // choosing the encoding (for instance, Next.js only offers gzip).
          if (compressResponses && (meshUpstream ?? isMeshUpstream(request[kProxiedUpstream]))) {
            headers['accept-encoding'] = 'identity'
          }

          if (requestHeaders) {
            applyHeaders(headers, requestHeaders)
          }

          request.log.trace({ headers }, 'rewritten headers before proxying')

          return headers
        },
        onResponse: (_, reply, res) => {
          app.openTelemetry?.endHTTPSpanClient(reply.request.proxedCallSpan, {
            statusCode: reply.statusCode,
            headers: res.headers
          })

          // Response handlers own sending and disposal; tracing still completes once per upstream acquisition.
          const responseHandler = reply[kGatewayProxyResponseHandler]
          if (responseHandler) {
            // Hop-by-hop headers describe the connection to the upstream rather than the response: a handler
            // copying them onto the reply would close the connection of the client or misreport its framing.
            responseHandler.onResponse({ ...res, headers: withoutHopByHopHeaders(res.headers) })
            return
          }
          send(reply.request, reply, res.stream)
        },
        onError: (reply, { error }) => {
          app.log.error({ error: ensureLoggableError(error) }, 'Error while proxying request to another application')

          if (customOnError) {
            return customOnError(reply, { error })
          }

          if (reply[kGatewayProxyResponseHandler]) {
            return
          }
          return reply.send(error)
        },
        getUpstream
      }
    }

    // proxy.hostname: a string, or `{ name, root }`. Of a string, or of `root` true, the application
    // is proxied at the root of that host as well as at its prefix of every other host. Of `root`
    // false, it is proxied at its prefix of that host alone, and a request of any other host goes on
    // to the routes it matches, as the proxy of another application at /.
    const hostname = application.proxy?.hostname
    const host = typeof hostname === 'object' ? hostname?.name : hostname
    const atRoot = typeof hostname === 'object' ? hostname?.root !== false : true

    if (host && !atRoot) {
      proxyOptions.constraints = { host }
    }

    hostnameLessProxies.push(proxyOptions)

    if (host && atRoot) {
      await app.register(httpProxy, {
        ...proxyOptions,
        prefix: '/',
        constraints: { host }
      })
    }
  }

  // The hosts an application is proxied at the root of, which the others' prefixes are not of.
  const hostnames = opts.applications
    .map(s => s.proxy?.hostname)
    .filter(hostname => hostname && (typeof hostname !== 'object' || hostname.root !== false))
    .map(hostname => (typeof hostname === 'object' ? hostname.name : hostname))
  for (const options of hostnameLessProxies) {
    // One of a host of its own, `root` false, is of that host alone already.
    if (hostnames.length > 0 && !options.constraints?.host) {
      options.constraints = { notHost: hostnames }
    }

    await app.register(httpProxy, options)
  }

  if (wsUpstreams) {
    const upstreams = wsUpstreams
    app.addHook('onClose', () => {
      upstreams.close()
    })
  }

  opts.capability?.registerMeta(meta)
}

export const proxy = fp(proxyPlugin)
