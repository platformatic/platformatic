import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { isIPv4 } from 'node:net'

// Requests coming from the Watt mesh network (runtime.inject(), the gateway and other applications)
// reach the development server over a loopback connection, but with "<id>.plt.local" as Host.
// Since 3.0.261221-rc the Nitro development server only trusts localhost and loopback hosts, and
// there is no way to set its "devServer.accessControl.trustedHosts" option in the processes started
// by "nitro dev" or by a custom command. The mesh host is therefore replaced with the local
// name "localhost" before Nitro inspects it.
//
// Only the mesh host of requests received from a loopback peer is rewritten: any other host and
// the headers identifying the original client (such as X-Forwarded-For) are left untouched, so
// Nitro keeps refusing remote clients forwarded by the gateway.

const channel = 'http.server.request.start'
const meshHostPattern = /^[a-z0-9._-]+\.plt\.local\.?(?::\d+)?$/i

export const devAccessControlVersions = '>=3.0.261221-0'

function normalizeAddress (address) {
  return address?.replace(/^::ffff:(?=\d+\.)/i, '')
}

function isLoopback (address) {
  return address === '::1' || (isIPv4(address ?? '') && address.startsWith('127.'))
}

function isMeshHost (host) {
  return typeof host === 'string' && meshHostPattern.test(host.trim())
}

function setHeader (request, name, value) {
  request.headers[name] = value

  const rawHeaders = request.rawHeaders ?? []
  for (let i = 0; i < rawHeaders.length - 1; i += 2) {
    if (rawHeaders[i].toLowerCase() === name) {
      rawHeaders[i + 1] = value
    }
  }
}

export function rewriteMeshHost (request) {
  const host = request.headers.host
  const forwardedHost = request.headers['x-forwarded-host']
  const meshHost = isMeshHost(host)
  const forwardedHosts = typeof forwardedHost === 'string' ? forwardedHost.split(',') : []
  const meshForwardedHost = forwardedHosts.some(isMeshHost)

  if (!meshHost && !meshForwardedHost) {
    return
  }

  const localAddress = normalizeAddress(request.socket?.localAddress)
  if (!isLoopback(normalizeAddress(request.socket?.remoteAddress)) || !isLoopback(localAddress)) {
    return
  }

  // "localhost" rather than the address itself: Nitro's cross-site check does not recognize "[::1]".
  const localHost = `localhost:${request.socket.localPort}`

  if (meshHost) {
    setHeader(request, 'host', localHost)
  }

  if (meshForwardedHost) {
    setHeader(request, 'x-forwarded-host', forwardedHosts.map(h => (isMeshHost(h) ? localHost : h)).join(','))
  }
}

export function enableMeshHostRewrite () {
  const onRequest = ({ request }) => rewriteMeshHost(request)
  subscribe(channel, onRequest)
  return () => unsubscribe(channel, onRequest)
}
