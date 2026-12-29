import { deepStrictEqual, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { satisfies } from 'semver'
import { request } from 'undici'
import { prepareRuntimeWithApplications, setAdditionalDependencies, setFixturesDir } from '../../basic/test/helper.js'
import { resolveNitroPackage } from '../index.js'
import { devAccessControlVersions, enableMeshHostRewrite, rewriteMeshHost } from '../lib/dev-access.js'

setFixturesDir(resolve(import.meta.dirname, './fixtures'))
setAdditionalDependencies(['nitro', 'nitropack', 'vite'])

function rewrite (headers, address = '127.0.0.1') {
  const req = {
    headers: { ...headers },
    rawHeaders: Object.entries(headers).flatMap(([name, value]) => [name.toUpperCase(), value]),
    socket: { remoteAddress: address, localAddress: address, localPort: 3000 }
  }
  rewriteMeshHost(req)
  deepStrictEqual(req.rawHeaders.filter((_, i) => i % 2 === 1), Object.values(req.headers))
  return req.headers
}

test('replaces the mesh host of loopback requests', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    deepStrictEqual(rewrite({ host: 'frontend.plt.local' }, address), { host: 'localhost:3000' })
  }

  deepStrictEqual(
    rewrite({ host: 'frontend.plt.local', 'x-forwarded-host': 'gateway.plt.local', 'x-forwarded-for': '10.0.0.1' }),
    { host: 'localhost:3000', 'x-forwarded-host': 'localhost:3000', 'x-forwarded-for': '10.0.0.1' }
  )
})

test('leaves other hosts and remote peers untouched', () => {
  for (const headers of [
    { host: 'example.com' },
    { host: 'frontend.plt.local.example.com' },
    { host: '127.0.0.1:3000', 'x-forwarded-host': 'example.com' }
  ]) {
    deepStrictEqual(rewrite(headers), headers)
  }

  deepStrictEqual(rewrite({ host: 'frontend.plt.local' }, '192.168.1.10'), { host: 'frontend.plt.local' })
})

test('rewrites the host of an HTTP server until disabled', async t => {
  const server = createServer((req, res) => res.end(req.headers.host))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const { port } = server.address()

  const getHost = () => new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, agent: false, headers: { host: 'frontend.plt.local' } }, res => {
      res.setEncoding('utf-8')
      res.on('data', resolve)
    }).on('error', reject)
  })

  const disable = enableMeshHostRewrite()
  strictEqual(await getHost(), `localhost:${port}`)
  disable()
  strictEqual(await getHost(), 'frontend.plt.local')
})

test('accepts local requests through the gateway and keeps refusing remote clients', async t => {
  const nitro = await resolveNitroPackage(import.meta.dirname)
  if (!satisfies(nitro.packageJson.version, devAccessControlVersions, { includePrerelease: true })) {
    t.skip('This Nitro version has no development access control')
    return
  }

  const prefix = '/nested/base/dir'
  const { runtime, url } = await prepareRuntimeWithApplications(t, 'composer-autodetect-prefix', false, 'js', prefix)

  const sameOrigin = await request(`${url}${prefix}/api/hello`, { headers: { origin: url } })
  await sameOrigin.body.dump()
  strictEqual(sameOrigin.statusCode, 200)

  const remote = await runtime.inject('frontend', {
    method: 'GET',
    url: `${prefix}/api/hello`,
    headers: { 'x-forwarded-for': '203.0.113.10' }
  })
  strictEqual(remote.statusCode, 403)
})
