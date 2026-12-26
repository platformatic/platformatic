import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { createSeaNativeLoader, materializeDlopenPath } from '../lib/sea-native.js'

test('dlopen preserves external Windows namespaces and materializes embedded paths', () => {
  const identity = { materialize: path => path }
  const unc = String.raw`\\?\UNC\server\share\binding.node`
  const drive = String.raw`\\?\C:\bundle\binding.node`
  strictEqual(materializeDlopenPath(identity, unc), unc)
  strictEqual(materializeDlopenPath(identity, drive), drive)
  const loader = {
    materialize (path) {
      ok([String.raw`\\server\share\binding.node`, String.raw`C:\bundle\binding.node`].includes(path))
      return 'extracted.node'
    }
  }
  strictEqual(materializeDlopenPath(loader, unc), 'extracted.node')
  strictEqual(materializeDlopenPath(loader, drive), 'extracted.node')
})

test('native packages are extracted lazily, with supporting libraries but without unrelated JS packages', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sea-native-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'bundle')
  const disk = join(root, 'extracted')
  const addon = join(source, 'node_modules/addon')
  const library = join(source, 'node_modules/library')
  const unused = join(source, 'node_modules/unused')
  const plain = join(source, 'node_modules/plain')
  const directories = []
  for (const path of [addon, library, unused, plain, disk]) {
    directories.push(mkdir(path, { recursive: true }))
  }
  await Promise.all(directories)
  await writeFile(join(addon, 'package.json'), JSON.stringify({
    dependencies: { library: '*', plain: '*' },
    optionalDependencies: { unused: '*' }
  }))
  await writeFile(join(addon, 'binding.node'), 'native binary')
  await writeFile(join(addon, 'data.json'), '{"included":true}')
  await writeFile(join(addon, 'command'), 'executable')
  await chmod(join(addon, 'command'), 0o700)
  await writeFile(join(library, 'package.json'), '{}')
  await writeFile(join(library, 'libsupport.so.1'), 'shared library')
  await writeFile(join(unused, 'binding.node'), 'never used')
  await writeFile(join(unused, 'package.json'), '{}')
  await writeFile(join(plain, 'package.json'), '{}')
  await writeFile(join(plain, 'index.js'), 'module.exports = {}')
  const modes = { [relative(source, join(addon, 'command')).split(sep).join('/')]: 0o700 }
  const loader = createSeaNativeLoader(source, modes, disk)
  deepStrictEqual(await readdir(disk), [])

  const target = loader.materialize(join(addon, 'binding.node'))
  strictEqual(await readFile(target, 'utf8'), 'native binary')
  strictEqual(await readFile(join(dirname(target), 'data.json'), 'utf8'), '{"included":true}')
  if (process.platform !== 'win32') {
    strictEqual((await stat(join(dirname(target), 'command'))).mode & 0o777, 0o700)
  }
  ok(existsSync(join(disk, 'node_modules/library/libsupport.so.1')))
  ok(!existsSync(join(disk, 'node_modules/plain')))
  ok(!existsSync(join(disk, 'node_modules/unused')))
  strictEqual(loader.materialize(join(addon, 'binding.node')), target)
  strictEqual(loader.virtualize(target), join(addon, 'binding.node'))
  strictEqual(loader.materialize(join(root, 'external.node')), join(root, 'external.node'))
})

test('native extraction failures have a stable code and permit retrying', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sea-native-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'bundle')
  const disk = join(root, 'extracted')
  await mkdir(source)
  await mkdir(disk)
  await writeFile(join(source, 'package.json'), '{}')
  await writeFile(join(source, 'binding.node'), 'native binary')
  await mkdir(join(disk, 'binding.node'))

  const loader = createSeaNativeLoader(source, {}, disk)
  throws(() => loader.materialize(join(source, 'binding.node')), { code: 'PLT_RUNTIME_SEA_NATIVE_EXTRACTION' })
  for (const name of await readdir(disk)) {
    ok(!name.startsWith('.extract-'), name)
  }
  await rm(join(disk, 'binding.node'), { recursive: true })
  strictEqual(await readFile(loader.materialize(join(source, 'binding.node')), 'utf8'), 'native binary')
  throws(() => createSeaNativeLoader(source, {}, join(root, 'missing')), { code: 'PLT_RUNTIME_SEA_NATIVE_EXTRACTION' })
})

test('a terminated worker cannot block extraction or publish a partial file', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'sea-native-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'bundle')
  const disk = join(root, 'extracted')
  await mkdir(source)
  await mkdir(disk)
  const filename = join(source, 'binding.node')
  await writeFile(filename, 'complete')

  // Pause the worker during its first write so termination cannot run JS cleanup.
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    const fs = require('node:fs')
    const write = fs.writeFileSync
    fs.writeFileSync = (path, data, options) => {
      write(path, data.subarray(0, 1), options)
      parentPort.postMessage('writing')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    }
    require('node:module').syncBuiltinESMExports()
    const { createSeaNativeLoader } = require(workerData.loader)
    createSeaNativeLoader(workerData.source, {}, workerData.disk).materialize(workerData.filename)
  `, { eval: true, workerData: { source, disk, filename, loader: fileURLToPath(new URL('../lib/sea-native.js', import.meta.url)) } })
  t.after(() => worker.terminate())
  await once(worker, 'message')
  await worker.terminate()
  ok(!existsSync(join(disk, 'binding.node')))

  const replacement = createSeaNativeLoader(source, {}, disk)
  strictEqual(await readFile(replacement.materialize(filename), 'utf8'), 'complete')
})

test('workers coordinate extraction into the same directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sea-native-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'bundle')
  const disk = join(root, 'extracted')
  await mkdir(source)
  await mkdir(disk)
  await writeFile(join(source, 'package.json'), '{}')
  const binary = Buffer.alloc(1024 * 1024, 42)
  await writeFile(join(source, 'binding.node'), binary)

  const pending = []
  for (let i = 0; i < 4; i++) {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads')
      const { readFileSync } = require('node:fs')
      const { join } = require('node:path')
      const { createSeaNativeLoader } = require(workerData.loader)
      const loader = createSeaNativeLoader(workerData.source, {}, workerData.disk)
      const path = loader.materialize(join(workerData.source, 'binding.node'))
      parentPort.postMessage({ path, bytes: readFileSync(path).length })
    `, { eval: true, workerData: { source, disk, loader: fileURLToPath(new URL('../lib/sea-native.js', import.meta.url)) } })
    t.after(() => worker.terminate())
    pending.push(new Promise((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', code => {
        if (code !== 0) {
          reject(new Error(`Worker exited with code ${code}`))
        }
      })
    }))
  }

  for (const result of await Promise.all(pending)) {
    strictEqual(result.path, join(disk, 'binding.node'))
    strictEqual(result.bytes, binary.length)
  }

  let ready = 0
  for (const name of await readdir(disk)) {
    ok(!name.startsWith('.extract-'), name)
    if (name.startsWith('.ready-')) {
      ready++
    }
  }
  strictEqual(ready, 1)
})
