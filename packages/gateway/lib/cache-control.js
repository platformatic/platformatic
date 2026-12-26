// The cache-control of a response made of the responses of several applications: it is cached
// no longer, and by no more caches, than each of its parts may be. A part without a cache-control,
// or without a max-age, leaves the response without one too.
//
// It runs for each response, so each value is read once, in one pass, with no intermediate
// collections.

// The seconds of a directive's argument, or -1 when it has none or it is no whole number.
function secondsOf (value, start, end) {
  if (start >= end) {
    return -1
  }
  let seconds = 0
  for (let i = start; i < end; i++) {
    const code = value.charCodeAt(i)
    if (code < 48 || code > 57) {
      return -1
    }
    seconds = seconds * 10 + (code - 48)
  }
  return seconds
}

// The smaller of a running minimum and a part's value: -2 once any part has none (-1).
function minimum (current, value) {
  if (current === -2 || value === -1) {
    return -2
  }
  return current === -3 || value < current ? value : current
}

export function mergeCacheControl (values) {
  const count = values.length
  if (count === 0) {
    return
  }

  // -3: no part read yet; -2: a part has none, so the response has none either.
  let maxAge = -3
  let sharedMaxAge = -3
  let staleWhileRevalidate = -3
  let staleIfError = -3
  let noStore = false
  let noCache = false
  let isPrivate = false
  let allPublic = true
  let mustRevalidate = false
  let proxyRevalidate = false
  let allImmutable = true

  for (let p = 0; p < count; p++) {
    const value = values[p]
    if (!value) {
      return
    }

    // The directives of one part: the last of a name is the one it keeps, as a header's parser does.
    let partMaxAge = -1
    let partSharedMaxAge = -1
    let hasSharedMaxAge = false
    let partStaleWhileRevalidate = -1
    let partStaleIfError = -1
    let partPublic = false
    let partImmutable = false

    const length = value.length
    let start = 0
    while (start <= length) {
      let end = value.indexOf(',', start)
      if (end === -1) {
        end = length
      }
      let from = start
      let to = end
      while (from < to && (value.charCodeAt(from) === 32 || value.charCodeAt(from) === 9)) from++
      while (to > from && (value.charCodeAt(to - 1) === 32 || value.charCodeAt(to - 1) === 9)) to--
      if (from < to) {
        const equals = value.indexOf('=', from)
        const nameEnd = equals === -1 || equals > to ? to : equals
        const name = value.slice(from, nameEnd).toLowerCase()
        const argumentStart = nameEnd === to ? to : nameEnd + 1
        switch (name) {
          case 'no-store':
            noStore = true
            break
          case 'no-cache':
            noCache = true
            break
          case 'private':
            isPrivate = true
            break
          case 'public':
            partPublic = true
            break
          case 'must-revalidate':
            mustRevalidate = true
            break
          case 'proxy-revalidate':
            proxyRevalidate = true
            break
          case 'immutable':
            partImmutable = true
            break
          case 'max-age':
            partMaxAge = secondsOf(value, argumentStart, to)
            break
          case 's-maxage':
            hasSharedMaxAge = true
            partSharedMaxAge = secondsOf(value, argumentStart, to)
            break
          case 'stale-while-revalidate':
            partStaleWhileRevalidate = secondsOf(value, argumentStart, to)
            break
          case 'stale-if-error':
            partStaleIfError = secondsOf(value, argumentStart, to)
            break
        }
      }
      start = end + 1
    }

    maxAge = minimum(maxAge, partMaxAge)
    sharedMaxAge = minimum(sharedMaxAge, hasSharedMaxAge ? partSharedMaxAge : partMaxAge)
    staleWhileRevalidate = minimum(staleWhileRevalidate, partStaleWhileRevalidate)
    staleIfError = minimum(staleIfError, partStaleIfError)
    allPublic = allPublic && partPublic
    allImmutable = allImmutable && partImmutable
  }

  if (noStore) {
    return 'no-store'
  }
  if (noCache) {
    return 'no-cache'
  }
  if (maxAge < 0) {
    return
  }

  let header = isPrivate ? 'private, ' : allPublic ? 'public, ' : ''
  header += `max-age=${maxAge}`
  if (!isPrivate && sharedMaxAge >= 0 && sharedMaxAge !== maxAge) {
    header += `, s-maxage=${sharedMaxAge}`
  }
  if (staleWhileRevalidate >= 0) {
    header += `, stale-while-revalidate=${staleWhileRevalidate}`
  }
  if (staleIfError >= 0) {
    header += `, stale-if-error=${staleIfError}`
  }
  if (mustRevalidate) {
    header += ', must-revalidate'
  }
  if (!isPrivate && proxyRevalidate) {
    header += ', proxy-revalidate'
  }
  if (allImmutable) {
    header += ', immutable'
  }
  return header
}
