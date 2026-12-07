export function prefixWithSlash (url) {
  if (typeof url === 'string') {
    return url.startsWith('/') ? url : `/${url}`
  }
  return ''
}

// Normalize an application prefix so that it always starts with a slash and
// never ends with one, avoiding double slashes in the composed paths.
export function normalizePrefix (prefix) {
  if (typeof prefix !== 'string') {
    return ''
  }

  return prefixWithSlash(prefix).replace(/\/+$/, '')
}

/**
 * detect if a application if fetchable, so if it has configuration to retrieve schema info (openapi or gql)
 * a application can have openapi and/or gql either from a remote application or from file
 * note application.origin is always been set if missing at index.js
 * @returns {boolean}
 */
export function isFetchable (application) {
  return Boolean((application?.openapi && application.openapi.url) || (application?.graphql && !application.graphql.file))
}

// The headers that describe a connection rather than the response received on it (RFC 9110, section 7.6.1).
const hopByHopHeaders = ['connection', 'keep-alive', 'proxy-connection', 'te', 'transfer-encoding', 'upgrade']

// Returns a copy of the headers of an upstream response without those that describe the connection
// to the upstream: the hop-by-hop ones, and those which its Connection header names.
export function withoutHopByHopHeaders (headers) {
  const excluded = new Set(hopByHopHeaders)

  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'connection') {
      // Repeated headers are an array, which is joined with commas as a string
      for (const nominated of String(value).split(',')) {
        excluded.add(nominated.trim().toLowerCase())
      }
    }
  }

  const forwarded = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!excluded.has(name.toLowerCase())) {
      forwarded[name] = value
    }
  }

  return forwarded
}
