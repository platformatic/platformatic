import { RuntimeApiClient } from '@platformatic/control'
import { deepStrictEqual, fail, ok, rejects, strictEqual } from 'node:assert'
import { cp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { collectSeaAssets, resolveSeaDependency } from '../lib/commands/sea/main.js'
import { createTemporaryDirectory, executeCommand, waitForStart, wattpm } from './helper.js'

const nodePackage = fileURLToPath(new URL('../../node/', import.meta.url))
const vitePackage = fileURLToPath(new URL('../../vite/', import.meta.url))
const nextPackage = fileURLToPath(new URL('../../next/', import.meta.url))
const [nodeMajor, nodeMinor] = process.versions.node.split('.')
const supportsSea = Number(nodeMajor) > 26 || (nodeMajor === '26' && Number(nodeMinor) >= 15)
const integration = { skip: !supportsSea || process.env.PLT_SEA_INTEGRATION !== 'true', timeout: 300_000 }

async function writeJson (path, value) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value))
}

async function createProject (t) {
  const directory = await createTemporaryDirectory(t, 'sea')
  const root = join(directory, 'project')
  await writeJson(join(root, 'package.json'), {
    name: 'sea-test',
    type: 'module',
    dependencies: { '@platformatic/node': '3.83.0' }
  })
  await mkdir(join(root, 'node_modules/@platformatic'), { recursive: true })
  await symlink(nodePackage, join(root, 'node_modules/@platformatic/node'), 'junction')
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json',
    server: { hostname: '127.0.0.1', port: 0 },
    logger: { level: 'info' }
  })
  await writeFile(join(root, 'index.js'), `
import { createServer } from 'node:http'
export function create () {
  return createServer((req, res) => res.end(process.env.SEA_TEST_VALUE ?? 'hello'))
}
`)
  return { directory, root }
}

async function assertNoStagingDirectory (directory) {
  for (const name of await readdir(directory)) {
    ok(!name.startsWith('.watt-sea-'), name)
  }
}

function fetchConcurrently (url) {
  const requests = []
  for (let i = 0; i < 4; i++) {
    requests.push(fetch(url))
  }
  return Promise.all(requests)
}

async function waitForExecutable (child) {
  const exited = child.then(result => fail(`Executable exited before startup:\n${result.stdout}\n${result.stderr}`))
  return Promise.race([waitForStart(child), exited])
}

async function stopExecutable (child) {
  // Windows terminates a process immediately on SIGTERM, bypassing normal shutdown.
  const client = new RuntimeApiClient()
  try {
    await client.stopRuntime(child.pid)
    const result = await child
    strictEqual(result.exitCode, 0, result.stderr)
  } finally {
    await client.close()
  }
}

async function createOverwriteHandler (directory, output, overwrite) {
  const handler = join(directory, 'overwrite-prompt.js')
  await writeFile(handler, `
import { strictEqual } from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
export async function prompt (question) {
  strictEqual(question.type, 'confirm')
  strictEqual(question.name, 'overwrite')
  strictEqual(question.default, false)
  strictEqual(question.message.includes(${JSON.stringify(output)}), true)
  strictEqual(readFileSync(${JSON.stringify(output)}, 'utf8'), 'previous executable')
  strictEqual(existsSync(${JSON.stringify(join(directory, 'build-started'))}), false)
  return { overwrite: ${overwrite} }
}
`)
  return pathToFileURL(handler).href
}

test('sea help describes the application packaging command', async () => {
  const { stdout } = await wattpm('help', 'sea')
  ok(stdout.includes('sea [root]'))
  ok(stdout.includes('--zip'))
  ok(stdout.includes('--no-build'))
})

test('sea reports unsupported Node.js versions without changing other commands', { skip: supportsSea }, async () => {
  const result = await wattpm('sea', { reject: false })
  strictEqual(result.exitCode, 1)
  ok(result.stdout.includes('PLT_SEA_NODE_VERSION'))
})

for (const interactive of [false, true]) {
  test(`sea preserves existing output before building when ${interactive ? 'overwrite is declined' : 'there is no terminal'}`, {
    skip: !supportsSea
  }, async t => {
    const { directory, root } = await createProject(t)
    const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app')
    await writeFile(output, 'previous executable')
    await writeJson(join(root, 'watt.json'), {
      $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json',
      application: { commands: { build: 'node build.js' } }
    })
    await writeFile(join(root, 'build.js'), `
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(directory, 'build-started'))}, '')
`)
    const env = {
      PLT_USER_INPUT_HANDLER: interactive ? await createOverwriteHandler(directory, output, false) : ''
    }
    const result = await wattpm('sea', root, '-o', output, { env, reject: false })
    strictEqual(result.exitCode, interactive ? 0 : 1, result.stdout)
    ok(result.stdout.includes(interactive ? 'SEA build cancelled' : 'interactive confirmation'))
    strictEqual(await readFile(output, 'utf8'), 'previous executable')
    await rejects(readFile(join(directory, 'build-started')), { code: 'ENOENT' })
    await assertNoStagingDirectory(directory)
  })
}

test('sea restores approved default output when a failed build cleans dist', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  const output = join(root, 'dist', process.platform === 'win32' ? 'project.exe' : 'project')
  await mkdir(dirname(output))
  await writeFile(output, 'previous executable', { mode: 0o755 })
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json',
    application: { commands: { build: 'node build.js' } }
  })
  const marker = join(directory, 'build-started')
  await writeFile(join(root, 'build.js'), `
import { rmSync, writeFileSync } from 'node:fs'
rmSync('dist', { recursive: true })
writeFileSync(${JSON.stringify(marker)}, 'cleaned')
process.exitCode = 1
`)
  const handler = await createOverwriteHandler(directory, await realpath(output), true)
  const result = await wattpm('sea', root, { env: { PLT_USER_INPUT_HANDLER: handler }, reject: false })
  strictEqual(result.exitCode, 1, result.stdout)
  strictEqual(await readFile(marker, 'utf8'), 'cleaned')
  strictEqual(await readFile(output, 'utf8'), 'previous executable')
  if (process.platform !== 'win32') {
    ok((await stat(output)).mode & 0o100)
  }
})

test('sea preserves approved existing output if packaging fails', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app')
  await writeFile(output, 'previous executable')
  await writeJson(join(root, 'package.json'), {
    name: 'sea-test',
    dependencies: { 'sea-missing-package': '*' }
  })
  const handler = await createOverwriteHandler(directory, output, true)
  const result = await wattpm('sea', root, '--no-build', '-o', output, {
    env: { PLT_USER_INPUT_HANDLER: handler },
    reject: false
  })
  strictEqual(result.exitCode, 1)
  ok(result.stdout.includes('PLT_SEA_DEPENDENCY_NOT_FOUND'))
  strictEqual(await readFile(output, 'utf8'), 'previous executable')
  await assertNoStagingDirectory(directory)
})

test('sea includes native addons without loading or extracting them at build time', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  await writeFile(join(root, 'binding.node'), 'native addon')
  const assets = await collectSeaAssets({ root, output: join(directory, 'app') })
  strictEqual(await readFile(assets['app/binding.node'], 'utf8'), 'native addon')
})

test('sea includes native optional dependencies', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  await writeJson(join(root, 'package.json'), { name: 'sea-test', optionalDependencies: { native: '*' } })
  await writeJson(join(root, 'node_modules/native/package.json'), { name: 'native', version: '1.0.0' })
  await writeFile(join(root, 'node_modules/native/binding.node'), 'native addon')
  const assets = await collectSeaAssets({ root, output: join(directory, 'app') })
  strictEqual(await readFile(assets['app/node_modules/native/binding.node'], 'utf8'), 'native addon')
})

test('sea omits TypeScript declarations and maps from projects and dependencies unless explicitly included', async t => {
  const { directory, root } = await createProject(t)
  await writeJson(join(root, 'package.json'), { name: 'sea-test', dependencies: { declarations: '*' } })
  const dependency = join(root, 'node_modules/declarations')
  await writeJson(join(dependency, 'package.json'), { name: 'declarations', main: 'index.js' })
  await writeFile(join(dependency, 'index.js'), 'module.exports = {}')
  const declarations = ['index.d.ts', 'index.d.mts', 'index.d.cts', 'index.d.ts.map', 'index.d.mts.map', 'index.d.cts.map']
  for (const source of [root, dependency]) {
    for (const name of declarations) {
      await writeFile(join(source, name), '// declaration fixture')
    }
    await writeFile(join(source, 'runtime.ts'), 'export const value = 42')
    await writeFile(join(source, 'runtime.js.map'), '{}')
  }

  const options = { root, output: join(directory, 'app') }
  const assets = await collectSeaAssets(options)
  for (const destination of ['app', 'app/node_modules/declarations']) {
    for (const name of declarations) {
      ok(!assets[`${destination}/${name}`])
    }
    ok(assets[`${destination}/runtime.ts`])
    ok(assets[`${destination}/runtime.js.map`])
  }

  const included = await collectSeaAssets({
    ...options,
    include: ['index.d.ts', 'node_modules/declarations/index.d.mts', 'node_modules/declarations/index.d.mts.map']
  })
  ok(included['app/index.d.ts'])
  ok(included['app/node_modules/declarations/index.d.mts'])
  ok(included['app/node_modules/declarations/index.d.mts.map'])
  ok(!included['app/node_modules/declarations/index.d.ts'])
})

test('sea reports missing required dependencies', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  await writeJson(join(root, 'package.json'), { name: 'sea-test', dependencies: { 'sea-missing-package': '*' } })
  await rejects(collectSeaAssets({ root, output: join(directory, 'app') }), {
    code: 'PLT_SEA_DEPENDENCY_NOT_FOUND'
  })
})

test('sea rejects source symlinks escaping the project', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  await writeFile(join(directory, 'outside.js'), 'secret')
  await symlink(join(directory, 'outside.js'), join(root, 'outside.js'))
  await rejects(collectSeaAssets({ root, output: join(directory, 'app') }), {
    code: 'PLT_SEA_UNSUPPORTED_PATH'
  })
})

test('sea preserves nested versions, workspace links, and excludes secrets and build tooling', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  const workspace = join(directory, 'workspace')
  await writeJson(join(workspace, 'package.json'), {
    name: 'workspace',
    version: '1.0.0',
    dependencies: { value: '1.0.0' }
  })
  await writeJson(join(workspace, 'node_modules/value/package.json'), { name: 'value', version: '1.0.0' })
  await writeFile(join(workspace, 'node_modules/value/index.js'), 'module.exports = 1')
  await symlink(workspace, join(root, 'node_modules/workspace'), 'junction')
  await writeJson(join(root, 'node_modules/value/package.json'), { name: 'value', version: '2.0.0' })
  await writeFile(join(root, 'node_modules/value/index.js'), 'module.exports = 2')
  await writeJson(join(root, 'package.json'), {
    name: 'sea-test',
    dependencies: { workspace: 'workspace:*', value: '2.0.0' },
    devDependencies: { 'not-installed-dev-tool': '*' },
    optionalDependencies: { 'not-installed-optional': '*' }
  })
  await writeFile(join(root, '.env'), 'SEA_SECRET=do-not-embed')
  await writeFile(join(root, 'build.env'), 'SEA_SECRET=do-not-embed')
  await writeFile(join(root, '.session-key'), 'secret session key')
  await mkdir(join(root, 'docs'))
  await writeFile(join(root, 'docs/asset.txt'), 'extra asset')
  await writeFile(join(root, 'omit.txt'), 'omit')
  await writeFile(join(root, 'build-settings'), 'SEA_SECRET=omitted-despite-its-name')

  const assets = await collectSeaAssets({
    root,
    output: join(directory, 'app'),
    include: ['**/asset.txt'],
    exclude: ['omit.txt'],
    omittedFiles: [join(root, 'build-settings')]
  })
  strictEqual(await readFile(assets['app/node_modules/value/index.js'], 'utf8'), 'module.exports = 2')
  strictEqual(await readFile(assets['app/node_modules/workspace/node_modules/value/index.js'], 'utf8'), 'module.exports = 1')
  ok(assets['app/docs/asset.txt'])
  for (const path of Object.keys(assets)) {
    ok(!path.includes('.env') && !path.endsWith('.session-key') && !path.endsWith('omit.txt'), path)
    ok(!path.includes('not-installed'), path)
  }
  ok(!assets['app/build-settings'])
})

test('sea rejects subprocess production commands', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json',
    application: { commands: { production: 'node index.js' } }
  })
  const result = await wattpm('sea', root, '--no-build', '-o', join(directory, 'app.exe'), { reject: false })
  strictEqual(result.exitCode, 1)
  ok(result.stdout.includes('PLT_SEA_UNSUPPORTED_APPLICATION'))
})

test('sea rejects subprocess commands in discovered application configurations', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.83.0.json',
    applications: [{ id: 'api', path: './api' }]
  })
  await writeJson(join(root, 'api/watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json',
    application: { commands: { production: 'node index.js' } }
  })
  const output = join(directory, 'app.exe')
  const result = await wattpm('sea', root, '--no-build', '-o', output, { reject: false })
  strictEqual(result.exitCode, 1, result.stdout)
  ok(result.stdout.includes('PLT_SEA_UNSUPPORTED_APPLICATION'), result.stdout)
  await rejects(stat(output), { code: 'ENOENT' })
})

for (const source of ['env', 'envfile']) {
  test(`sea validates production commands with application ${source}`, { skip: !supportsSea }, async t => {
    const { directory, root } = await createProject(t)
    const application = { id: 'api', path: './api', envfile: 'settings' }
    if (source === 'env') {
      application.env = { SEA_COMMAND: 'node index.js' }
    }
    await writeFile(join(root, 'settings'), source === 'envfile' ? 'SEA_COMMAND=node index.js' : '')
    await writeFile(join(root, 'runtime.env'), 'SEA_COMMAND=')
    await writeJson(join(root, 'watt.json'), {
      $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.83.0.json',
      applications: [application]
    })
    await writeJson(join(root, 'api/watt.json'), {
      $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json',
      application: { commands: { production: '{SEA_COMMAND}' } }
    })
    const output = join(directory, 'app.exe')
    const result = await wattpm('sea', root, '--env', 'runtime.env', '--no-build', '-o', output, { reject: false })
    strictEqual(result.exitCode, 1, result.stdout)
    ok(result.stdout.includes('PLT_SEA_UNSUPPORTED_APPLICATION'), result.stdout)
    await rejects(stat(output), { code: 'ENOENT' })
  })
}

test('sea keeps application envfiles external even with explicit includes', { skip: !supportsSea }, async t => {
  const { directory, root } = await createProject(t)
  const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app')
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.83.0.json',
    server: { hostname: '127.0.0.1', port: 0 },
    applications: [
      { id: 'api', path: './api', envfile: 'api/settings' },
      { id: 'dev', path: './dev', envfile: '{SEA_DEV_SETTINGS}', enabled: false }
    ]
  })
  await writeJson(join(root, 'api/watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json'
  })
  await cp(join(root, 'index.js'), join(root, 'api/index.js'))
  await writeFile(join(root, 'api/settings'), 'SEA_TEST_VALUE=private-build-value')
  await writeFile(join(root, 'dev-settings'), 'SEA_TEST_VALUE=private-dev-value')
  await wattpm('sea', root, '--no-build', '--include', '**/*settings', '-o', output, {
    env: { SEA_DEV_SETTINGS: 'dev-settings' }
  })
  const binary = await readFile(output)
  ok(!binary.includes('private-build-value'))
  ok(!binary.includes('private-dev-value'))

  await rm(root, { recursive: true, force: true })
  await mkdir(join(directory, 'api'))
  await writeFile(join(directory, 'api/settings'), 'SEA_TEST_VALUE=external-app-value')
  const child = executeCommand(output, { cwd: directory, reject: false })
  t.after(async () => {
    child.kill('SIGTERM')
    await child
  })
  const { url } = await waitForExecutable(child)
  strictEqual(await (await fetch(url)).text(), 'external-app-value')
  await stopExecutable(child)
})

test('sea keeps the selected standalone config when watt.json specifies another capability', {
  skip: !supportsSea,
  timeout: 180_000
}, async t => {
  const { directory, root } = await createProject(t)
  const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app')
  const selected = join(root, 'watt-sea.json')
  await writeFile(selected, await readFile(join(root, 'watt.json')))
  await writeJson(join(root, 'package.json'), {
    name: 'sea-config',
    type: 'module',
    main: 'factory.js',
    dependencies: { '@platformatic/node': '*' }
  })
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/vite/3.83.0.json'
  })

  await writeFile(join(root, 'factory.js'), `
import { createServer } from 'node:http'
export function create () {
  return createServer((req, res) => res.end('from-factory'))
}
`)
  await wattpm('sea', root, '--config', selected, '-o', output)
  await rm(root, { recursive: true, force: true })
  const child = executeCommand(output, { cwd: directory, reject: false })
  t.after(async () => {
    child.kill('SIGTERM')
    await child
  })
  const { url } = await waitForExecutable(child)
  strictEqual(await (await fetch(url)).text(), 'from-factory')
  await stopExecutable(child)
})

for (const zip of [false, true]) {
  test(`sea loads Sharp lazily without its source (${zip ? 'zip' : 'assets'})`, {
    skip: !supportsSea,
    timeout: 180_000
  }, async t => {
    const { directory, root } = await createProject(t)
    const output = join(directory, process.platform === 'win32' ? 'native.exe' : 'native')
    await writeJson(join(root, 'package.json'), {
      name: 'sea-native-test',
      type: 'module',
      dependencies: { '@platformatic/node': '3.83.0', sharp: '*' }
    })
    await symlink(await resolveSeaDependency('sharp', nextPackage), join(root, 'node_modules/sharp'), 'junction')
    await writeFile(join(root, 'index.js'), `
import { createServer } from 'node:http'
export function create () {
  return createServer(async (req, res) => {
    if (req.url === '/') {
      res.end('ready')
      return
    }

    try {
      const { default: sharp } = await import('sharp')
      const image = await sharp({
        create: { width: 4, height: 4, channels: 4, background: '#ff0000' }
      }).resize(2, 2).png().toBuffer()
      res.setHeader('content-type', 'image/png')
      res.end(image)
    } catch (error) {
      res.statusCode = 500
      res.end(error.stack)
    }
  })
}
`)
    const args = ['sea', root, '--no-build', '-o', output]
    if (zip) {
      args.push('--zip')
    }
    await wattpm(...args, { timeout: 120_000 })
    await rm(root, { recursive: true, force: true })

    const child = executeCommand(output, { cwd: directory, reject: false })
    t.after(async () => {
      child.kill('SIGTERM')
      await child
    })
    const started = await waitForExecutable(child)
    ok(started.url, started.raw.join('\n'))
    strictEqual(await (await fetch(started.url)).text(), 'ready')
    for (const response of await fetchConcurrently(new URL('/native', started.url))) {
      strictEqual(response.status, 200)
      strictEqual(response.headers.get('content-type'), 'image/png')
      const bytes = Buffer.from(await response.arrayBuffer())
      strictEqual(bytes.readUInt32BE(0), 0x89504e47)
    }
    await stopExecutable(child)
  })

  test(`sea runs without its source or node_modules (${zip ? 'zip' : 'assets'})`, {
    skip: !supportsSea,
    timeout: 180_000
  }, async t => {
    const { directory, root } = await createProject(t)
    const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app')
    await writeJson(join(root, 'package.json'), {
      name: 'sea-test',
      type: 'module',
      dependencies: { '@platformatic/node': '3.83.0', one: '*', two: '*', value: '2.0.0', local: 'workspace:*' },
      optionalDependencies: { 'sea-codec': '1.0.0' }
    })
    const local = join(root, 'packages/local')
    await writeJson(join(local, 'package.json'), {
      name: 'local',
      type: 'module',
      dependencies: { 'sea-codec': '3.0.0' },
      exports: { '.': './index.js', './schema': './docs/schema.json' }
    })
    await writeJson(join(local, 'docs/schema.json'), { title: 'workspace' })
    await writeJson(join(local, 'node_modules/sea-codec/package.json'), { name: 'sea-codec', version: '3.0.0' })
    await writeFile(join(local, 'node_modules/sea-codec/index.js'), 'module.exports = 3')
    await writeFile(join(local, 'index.d.ts'), 'export default {}')
    await writeFile(join(local, 'index.js'), `
import { readFileSync } from 'node:fs'
import codec from 'sea-codec'
export default { codec, declaration: readFileSync(new URL('./index.d.ts', import.meta.url), 'utf8') }
`)
    await symlink(local, join(root, 'node_modules/local'), 'junction')
    const shared = join(directory, 'shared-value')
    await writeJson(join(shared, 'package.json'), { name: 'value', version: '1.0.0' })
    await writeFile(join(shared, 'index.js'), 'module.exports = {}')
    await writeJson(join(root, 'node_modules/value/package.json'), { name: 'value', version: '2.0.0' })
    await writeFile(join(root, 'node_modules/value/index.js'), 'module.exports = {}')
    for (const name of ['one', 'two']) {
      const source = join(root, 'node_modules', name)
      const pkg = { name, version: '1.0.0', dependencies: { value: '1.0.0' } }
      if (name === 'one') {
        pkg.optionalDependencies = { 'sea-codec': '1.0.0' }
      } else {
        pkg.dependencies['sea-codec'] = '2.0.0'
        pkg.dependencies.one = '2.0.0'
      }
      await writeJson(join(source, 'package.json'), pkg)
      await writeFile(join(source, 'index.js'), "module.exports = require('value')")
      await mkdir(join(source, 'node_modules'))
      await symlink(shared, join(source, 'node_modules/value'), 'junction')
    }
    const codec = join(root, 'node_modules/two/node_modules/sea-codec')
    await writeJson(join(codec, 'package.json'), { name: 'sea-codec', version: '2.0.0' })
    await writeFile(join(codec, 'index.js'), 'module.exports = 2')
    await writeFile(join(root, 'node_modules/one/codec.js'), `
try {
  module.exports = require('sea-codec')
} catch (error) {
  module.exports = error.code
}
`)
    await writeFile(join(root, 'node_modules/two/codec.js'), "module.exports = require('sea-codec')")
    // The linked copy cannot see its consumer's private codec in the original installation.
    const isolated = join(directory, 'isolated-one')
    await writeJson(join(isolated, 'package.json'), {
      name: 'one',
      version: '2.0.0',
      imports: { '#codec': 'sea-codec', '#local': './local.js' },
      optionalDependencies: { 'sea-codec': '1.0.0' }
    })
    await cp(join(root, 'node_modules/one/codec.js'), join(isolated, 'index.js'))
    await writeFile(join(isolated, 'local.js'), 'module.exports = 42')
    await writeFile(join(isolated, 'probe.js'), `
module.exports = async specifier => {
  try {
    await import(specifier)
  } catch (error) {
    return error.code
  }
}
module.exports.require = specifier => {
  try {
    return require(specifier)
  } catch (error) {
    return error.code
  }
}
`)
    await symlink(isolated, join(root, 'node_modules/two/node_modules/one'), 'junction')
    await writeFile(join(root, 'node_modules/two/probe.js'), "module.exports = [require('one'), require('one/probe.js')]")
    await writeFile(join(root, 'index.js'), `
import { createServer } from 'node:http'
import { strictEqual } from 'node:assert'
import missing from 'one/codec.js'
import installed from 'two/codec.js'
import nested from 'two/probe.js'
import one from 'one'
import two from 'two'
import value from 'value'
import local from 'local'
import schema from 'local/schema' with { type: 'json' }
import relative from './packages/local/index.js'
export async function create () {
  strictEqual(missing, 'MODULE_NOT_FOUND')
  strictEqual(installed, 2)
  strictEqual(nested[0], 'MODULE_NOT_FOUND')
  strictEqual(await nested[1]('sea-codec/index.js'), 'ERR_MODULE_NOT_FOUND')
  strictEqual(nested[1].require('#codec'), 'MODULE_NOT_FOUND')
  strictEqual(await nested[1]('#codec'), 'ERR_MODULE_NOT_FOUND')
  strictEqual(nested[1].require('#local'), 42)
  strictEqual(local.declaration, 'export default {}')
  strictEqual(local.codec, 3)
  strictEqual(schema.title, 'workspace')
  return createServer((req, res) => res.end(process.env.SEA_TEST_VALUE + ':' + (one === two && one !== value && local === relative)))
}
`)
    await writeFile(join(root, '.env'), 'SEA_SECRET=do-not-embed-this-secret\n')
    const args = ['sea', root, '-o', output, '--include', 'node_modules/local/index.d.ts']
    args.push('--include', 'packages/local/docs/schema.json')
    if (zip) {
      args.push('--zip', '--no-build')
    }
    await writeFile(output, 'previous executable')
    const handler = await createOverwriteHandler(directory, output, true)
    await wattpm(...args, { env: { PLT_USER_INPUT_HANDLER: handler }, timeout: 120_000 })
    ok(!(await readFile(output)).includes(Buffer.from('do-not-embed-this-secret')))

    await rm(root, { recursive: true, force: true })
    await writeFile(join(directory, 'runtime.env'), 'SEA_TEST_VALUE=from-external-env\n')
    const child = executeCommand(output, '--env', 'runtime.env', { cwd: directory, reject: false })
    t.after(async () => {
      child.kill('SIGTERM')
      await child
    })
    const started = await waitForExecutable(child)
    ok(started.url, started.raw.join('\n'))
    strictEqual(await (await fetch(started.url)).text(), 'from-external-env:true')
    const client = new RuntimeApiClient()
    t.after(() => client.close())
    const metadata = await client.getRuntimeMetadata(child.pid)
    // macOS resolves /var to /private/var in process.execPath.
    strictEqual(await realpath(metadata.argv[0]), await realpath(output))
    deepStrictEqual(metadata.argv.slice(1), ['--env', 'runtime.env'])

    const help = await executeCommand(output, '--help', { cwd: directory })
    ok(help.stdout.includes('Starts the embedded Watt application'))
    await stopExecutable(child)
    await assertNoStagingDirectory(directory)
  })
}

test('sea streams React Suspense through Fastify and redirects before rendering', integration, async t => {
  const { directory, root } = await createProject(t)
  const output = join(directory, process.platform === 'win32' ? 'react.exe' : 'react')
  const dependencies = { '@platformatic/node': '*', fastify: '*', react: '*', 'react-dom': '*' }
  await writeJson(join(root, 'package.json'), { name: 'sea-react', type: 'module', dependencies })
  for (const name of ['fastify', 'react', 'react-dom']) {
    await symlink(await resolveSeaDependency(name, nextPackage), join(root, 'node_modules', name), 'junction')
  }
  await writeFile(join(root, 'loading.html'), '<p>Loading articles</p>')
  await writeFile(join(root, 'index.js'), `
import Fastify from 'fastify'
import { readFile } from 'node:fs/promises'
import { createElement as h, Suspense, use } from 'react'
import { renderToPipeableStream } from 'react-dom/server'

export async function create () {
  const app = Fastify()
  const articles = Promise.withResolvers()
  const template = await readFile(new URL('./loading.html', import.meta.url), 'utf8')
  const fallback = h('div', { dangerouslySetInnerHTML: { __html: template } })
  function Articles () {
    return h('article', null, use(articles.promise))
  }

  app.get('/latest', (req, reply) => reply.redirect('/'))
  app.post('/publish', async () => {
    articles.resolve('Published')
    return 'ok'
  })
  app.get('/', (req, reply) => {
    reply.hijack()
    const tree = h('main', null, h(Suspense, { fallback }, h(Articles)))
    const stream = renderToPipeableStream(tree, {
      onShellReady () {
        reply.raw.setHeader('content-type', 'text/html')
        stream.pipe(reply.raw)
      }
    })
  })
  return app
}
`)
  await wattpm('sea', root, '-o', output)
  await rm(root, { recursive: true, force: true })
  const child = executeCommand(output, { cwd: directory, reject: false })
  t.after(async () => {
    child.kill('SIGTERM')
    await child
  })
  const { url } = await waitForExecutable(child)
  const redirect = await fetch(new URL('/latest', url), { redirect: 'manual' })
  strictEqual(redirect.status, 302)
  strictEqual(redirect.headers.get('location'), '/')
  await redirect.body?.cancel()

  // Hold the data until the client sees the fallback, regardless of network chunk boundaries.
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  strictEqual(response.status, 200)
  let html = ''
  let published = false
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    html += chunk
    if (!published && html.includes('<p>Loading articles</p>')) {
      ok(!html.includes('Published'))
      const publish = await fetch(new URL('/publish', url), { method: 'POST' })
      strictEqual(await publish.text(), 'ok')
      published = true
    }
  }
  ok(published)
  ok(html.includes('<article>Published</article>'), html)
  await stopExecutable(child)
})

test('sea routes requests through Gateway to SQLite and two Sharp workers', integration, async t => {
  const { directory, root } = await createProject(t)
  const output = join(directory, process.platform === 'win32' ? 'gateway.exe' : 'gateway')
  const balancing = join(import.meta.dirname, '../../runtime/fixtures/load-balancing')
  const sqlite = join(import.meta.dirname, '../../db/test/fixtures/sqlite-basic')
  const dependencies = { sharp: '*' }
  for (const name of ['gateway', 'db', 'service']) {
    dependencies[`@platformatic/${name}`] = '*'
    await symlink(join(import.meta.dirname, '../..', name), join(root, 'node_modules/@platformatic', name), 'junction')
  }
  await symlink(await resolveSeaDependency('sharp', nextPackage), join(root, 'node_modules/sharp'), 'junction')
  await writeJson(join(root, 'package.json'), { name: 'sea-gateway', dependencies })

  // Reuse the two-worker topology with a gateway as the caller and a separate database service.
  const runtime = JSON.parse(await readFile(join(balancing, 'round-robin.json'), 'utf8'))
  runtime.logger.level = 'info'
  runtime.applications.push({ id: 'database', path: './services/database' })
  await writeJson(join(root, 'watt.json'), runtime)
  await writeJson(join(root, 'services/caller/watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/gateway/3.83.0.json',
    gateway: {
      applications: [
        { id: 'database', proxy: { prefix: '/api', rewritePrefix: '/' } },
        { id: 'target', proxy: { prefix: '/images', rewritePrefix: '/' } }
      ]
    }
  })
  const database = join(root, 'services/database')
  const config = JSON.parse(await readFile(join(sqlite, 'platformatic.db.json'), 'utf8'))
  await writeJson(join(database, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/db/3.83.0.json',
    db: { connectionString: '{SEA_SQLITE_URL}', graphql: false },
    migrations: config.migrations,
    types: { autogenerate: false }
  })
  await cp(join(sqlite, 'migrations'), join(database, 'migrations'), { recursive: true })
  const target = join(root, 'services/target')
  await mkdir(join(target, 'routes'), { recursive: true })
  await cp(join(balancing, 'services/target/platformatic.json'), join(target, 'platformatic.json'))
  await writeFile(join(target, 'routes/image.cjs'), `
module.exports = async function (app) {
  app.get('/pixel', async () => {
    const { default: sharp } = await import('sharp')
    const image = sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } })
    const pixel = await image.raw().toBuffer()
    let binding
    for (const path of Object.keys(require.cache)) {
      if (path.endsWith('.node') && path.includes('sharp')) {
        binding = path
        break
      }
    }
    return { worker: globalThis.platformatic.workerId, pixel: [...pixel], binding }
  })
}
`)
  await wattpm('sea', root, '-o', output, { env: { SEA_SQLITE_URL: 'sqlite://:memory:' } })
  await rm(root, { recursive: true, force: true })
  const file = join(directory, 'graphs.sqlite')
  await writeFile(join(directory, 'runtime.env'), `SEA_SQLITE_URL=sqlite://${file}\n`)
  const child = executeCommand(output, '--env', 'runtime.env', { cwd: directory, reject: false })
  t.after(async () => {
    child.kill('SIGTERM')
    await child
  })
  const { url } = await waitForExecutable(child)
  const graphs = new URL('/api/graphs', url)
  const created = await fetch(graphs, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'tree' })
  })
  ok(created.ok, await created.text())
  deepStrictEqual(await (await fetch(graphs)).json(), [{ id: '1', name: 'tree' }])

  // Concurrent first imports must load the same materialized addon in both workers.
  const workers = new Set()
  let binding
  for (const response of await fetchConcurrently(new URL('/images/pixel', url))) {
    const result = await response.json()
    deepStrictEqual(result.pixel, [255, 0, 0])
    ok(result.binding)
    workers.add(result.worker)
    binding ??= result.binding
    strictEqual(result.binding, binding)
  }
  strictEqual(workers.size, 2)
  ok((await stat(binding)).isFile())
  await stopExecutable(child)

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    strictEqual(db.prepare('SELECT name FROM graphs').get().name, 'tree')
  } finally {
    db.close()
  }
})

test('sea serves Next.js SSR and static assets after a production build', integration, async t => {
  const { directory, root } = await createProject(t)
  const output = join(directory, process.platform === 'win32' ? 'next.exe' : 'next')
  await symlink(nextPackage, join(root, 'node_modules/@platformatic/next'), 'junction')
  for (const name of ['next', 'react', 'react-dom']) {
    await symlink(await resolveSeaDependency(name, nextPackage), join(root, 'node_modules', name), 'junction')
  }
  await writeJson(join(root, 'package.json'), {
    name: 'sea-next',
    dependencies: { '@platformatic/next': '*', next: '*', react: '*', 'react-dom': '*' }
  })
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/next/3.83.0.json',
    server: { hostname: '127.0.0.1', port: 0 },
    // Turbopack rejects the fixture's workspace links outside the temporary project.
    application: { commands: { build: 'node node_modules/next/dist/bin/next build --webpack' } }
  })
  await mkdir(join(root, 'pages'))
  await writeFile(join(root, 'pages/index.js'), `
export function getServerSideProps ({ query }) {
  return { props: { message: query.message } }
}
export default function Page ({ message }) {
  return <main>{message}</main>
}
`)
  await wattpm('sea', root, '-o', output, { env: { NEXT_TELEMETRY_DISABLED: '1' }, timeout: 240_000 })
  await rm(root, { recursive: true, force: true })
  const child = executeCommand(output, { cwd: directory, reject: false })
  t.after(async () => {
    child.kill('SIGTERM')
    await child
  })
  const { url } = await waitForExecutable(child)
  const response = await fetch(new URL('/?message=from-request', url))
  const html = await response.text()
  strictEqual(response.status, 200, html)
  ok(html.includes('<main>from-request</main>'), html)
  const script = html.match(/src="(\/_next\/static\/[^"]+\.js)"/)
  ok(script, html)
  const asset = await fetch(new URL(script[1], url))
  strictEqual(asset.status, 200)
  ok(asset.headers.get('content-type').includes('javascript'))
  ok((await asset.arrayBuffer()).byteLength > 0)
  await stopExecutable(child)
})

test('sea builds production-only Vite applications before packaging, with logging and telemetry', {
  skip: !supportsSea,
  timeout: 180_000
}, async t => {
  const { directory, root } = await createProject(t)
  const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app')
  await writeJson(join(root, 'package.json'), {
    name: 'sea-test',
    dependencies: { '@platformatic/node': '3.83.0', pino: '*' },
    devDependencies: { vite: '*' }
  })
  await symlink(await resolveSeaDependency('pino', nodePackage), join(root, 'node_modules/pino'), 'junction')
  await symlink(await resolveSeaDependency('vite', vitePackage), join(root, 'node_modules/vite'), 'junction')
  await writeJson(join(root, 'watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/runtime/3.83.0.json',
    envfile: 'settings',
    entrypoint: 'main',
    autoload: { path: 'services', mappings: { frontend: { id: 'frontend', enabled: 'production' } } },
    server: { hostname: '127.0.0.1', port: '{SEA_TEST_PORT}' },
    logger: { level: 'info', transport: { target: 'pino/file', options: { destination: 1 } } },
    telemetry: { applicationName: 'sea-test', exporter: { type: 'memory' } }
  })
  for (const id of ['main', 'backend']) {
    await writeJson(join(root, 'services', id, 'package.json'), { name: id, type: 'module' })
    await writeJson(join(root, 'services', id, 'watt.json'), {
      $schema: 'https://schemas.platformatic.dev/@platformatic/node/3.83.0.json'
    })
  }
  await writeFile(join(root, 'services/backend/index.js'), `
import { createServer } from 'node:http'
export function create () {
  return createServer((req, res) => res.end('from-backend'))
}
`)
  await writeFile(join(root, 'services/main/index.js'), `
import { createServer } from 'node:http'
export function create () {
  return createServer(async (req, res) => {
    const target = req.url === '/api' ? 'backend' : 'frontend'
    const response = await fetch('http://' + target + '.plt.local' + (req.url === '/api' ? '/' : req.url))
    res.end(await response.text())
  })
}
`)
  await symlink(vitePackage, join(root, 'node_modules/@platformatic/vite'), 'junction')
  await writeJson(join(root, 'services/frontend/package.json'), { name: 'frontend' })
  await writeJson(join(root, 'services/frontend/watt.json'), {
    $schema: 'https://schemas.platformatic.dev/@platformatic/vite/3.83.0.json',
    vite: { ssr: false }
  })
  await writeFile(join(root, 'services/frontend/index.html'), '<html><body>from-vite</body></html>')
  await rejects(readFile(join(root, 'services/frontend/dist/index.html')), { code: 'ENOENT' })
  await writeFile(join(root, 'settings'), 'SEA_TEST_PORT=0\nSEA_TEST_SECRET=never-embed-this-build-env\n')

  await wattpm('sea', root, '--zip', '--env', join(root, 'settings'), '-o', output, { timeout: 120_000 })
  const builtIndex = await readFile(join(root, 'services/frontend/dist/index.html'), 'utf8')
  ok(builtIndex.includes('from-vite'))
  ok((await readFile(join(root, 'services/frontend/dist/.platformatic-build.json'), 'utf8')).includes('basePath'))
  await rm(root, { recursive: true, force: true })
  await writeFile(join(directory, 'runtime.env'), 'SEA_TEST_PORT=0\n')
  const child = executeCommand(output, '--env', 'runtime.env', { cwd: directory, reject: false })
  t.after(async () => {
    child.kill('SIGTERM')
    await child
  })
  const started = await waitForExecutable(child)
  ok(started.url, started.raw.join('\n'))
  strictEqual(await (await fetch(new URL('/api', started.url))).text(), 'from-backend')
  strictEqual(await (await fetch(started.url)).text(), builtIndex)
  await stopExecutable(child)
})
