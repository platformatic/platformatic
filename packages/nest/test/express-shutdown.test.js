import { strictEqual } from 'node:assert'
import http from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ExpressAdapter } from '@nestjs/platform-express'
import { fixExpressWriteHeadForLightMyRequest } from '../lib/express-write-head.js'

// This test runs in its own file: light-my-request permanently patches the
// Express response prototype chain, so real HTTP requests on an Express app
// cannot be tested in a process that has already injected requests.

function createExpressAdapter () {
  const adapter = new ExpressAdapter()
  adapter.initHttpServer({})

  const instance = adapter.getInstance()
  instance.get('/hello', (req, res) => res.send('hi'))

  return { adapter, instance }
}

function get (port, path, agent) {
  return new Promise((resolve, reject) => {
    http.get({ port, path, agent }, res => {
      res.resume()
      res.on('end', () => resolve({ statusCode: res.statusCode, connection: res.headers.connection }))
    }).on('error', reject)
  })
}

test('NestJS shutdown still closes connections', async t => {
  const { adapter, instance } = createExpressAdapter()

  if (!Object.hasOwn(instance.response, 'writeHead')) {
    t.skip('NestJS does not wrap writeHead')
    return
  }

  instance.get('/slow', (req, res) => setTimeout(() => res.send('slow'), 300))
  fixExpressWriteHeadForLightMyRequest(instance)

  const server = adapter.getHttpServer()
  await new Promise(resolve => server.listen(0, resolve))
  const { port } = server.address()
  const agent = new http.Agent({ keepAlive: true })
  t.after(() => agent.destroy())

  const before = await get(port, '/hello', agent)
  strictEqual(before.statusCode, 200)
  strictEqual(before.connection, 'keep-alive')

  // A request in flight while the application closes must be answered with `Connection: close`.
  const inFlight = get(port, '/slow', agent)
  await delay(50)
  const closed = adapter.close()
  await delay(50)

  const during = await inFlight
  strictEqual(during.statusCode, 200)
  strictEqual(during.connection, 'close')

  await closed
})
