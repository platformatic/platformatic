// The number of requests the gateway asked to classify, read by the tests
export const calls = { count: 0 }

export default function classify (request) {
  calls.count++

  const priority = request.headers['x-priority']

  switch (priority) {
    case 'throw':
      throw new Error('kaboom')
    case 'reject':
      return Promise.reject(new Error('kaboom'))
    case 'async-low':
      return Promise.resolve('low')
    case 'not-a-string':
      return 42
    default:
      return priority
  }
}
