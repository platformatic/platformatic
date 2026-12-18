import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { test } from 'node:test'
import { ExpressAdapter } from '@nestjs/platform-express'
import inject from 'light-my-request'
import { fixExpressWriteHeadForLightMyRequest } from '../lib/express-write-head.js'

async function injectStream (dispatch, url) {
  return new Promise((resolve, reject) => {
    inject(dispatch, { method: 'GET', url, payloadAsStream: true }, (err, res) => {
      if (err) {
        reject(err)
        return
      }

      const chunks = []
      res
        .stream()
        .on('data', chunk => chunks.push(chunk))
        .on('error', reject)
        .on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, payload: Buffer.concat(chunks).toString() }))
    })
  })
}

function createExpressAdapter (options) {
  const adapter = new ExpressAdapter()
  adapter.initHttpServer(options)

  const instance = adapter.getInstance()
  instance.get('/hello', (req, res) => res.send('hi'))
  instance.get('/write-head', (req, res) => {
    res.writeHead(201, { 'content-type': 'text/plain' })
    res.end('wh')
  })

  return { adapter, instance, dispatch: adapter.getHttpServer().listeners('request')[0] }
}

test('streamed inject through the Express adapter', async () => {
  const { instance, dispatch } = createExpressAdapter()

  fixExpressWriteHeadForLightMyRequest(instance)

  const hello = await injectStream(dispatch, '/hello')
  strictEqual(hello.statusCode, 200)
  strictEqual(hello.payload, 'hi')

  const writeHead = await injectStream(dispatch, '/write-head')
  strictEqual(writeHead.statusCode, 201)
  strictEqual(writeHead.payload, 'wh')
})

test('does nothing when writeHead is not wrapped by NestJS', () => {
  const { instance } = createExpressAdapter()

  if (Object.hasOwn(instance.response, 'writeHead')) {
    // Simulate a custom wrapper unrelated to NestJS.
    const custom = function writeHead (...args) {
      return Object.getPrototypeOf(instance.response).writeHead.apply(this, args)
    }
    instance.response.writeHead = custom
    fixExpressWriteHeadForLightMyRequest(instance)
    strictEqual(instance.response.writeHead, custom)
    return
  }

  const before = instance.response.writeHead
  fixExpressWriteHeadForLightMyRequest(instance)
  strictEqual(instance.response.writeHead, before)
  ok(!Object.hasOwn(instance.response, 'writeHead'))
})

test('ignores missing instances', () => {
  deepStrictEqual(fixExpressWriteHeadForLightMyRequest(undefined), undefined)
  deepStrictEqual(fixExpressWriteHeadForLightMyRequest({}), undefined)
})
