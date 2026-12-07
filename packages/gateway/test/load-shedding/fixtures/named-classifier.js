export function classify (request) {
  return request.headers['x-priority']
}
