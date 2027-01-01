import { createDirectory } from '@platformatic/foundation'
import { deepStrictEqual, rejects, strictEqual } from 'node:assert'
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { request } from 'undici'
import { configurationFileIn, createRuntime, createTemporaryDirectory, updateConfigFile } from '../helpers.js'

const fixturesDir = join(import.meta.dirname, '..', '..', 'fixtures')

test('can start with a custom environment', async t => {
  const configFile = join(fixturesDir, 'configs', 'monorepo', 'watt.config.mjs')
  const app = await createRuntime(configFile, null, { env: { A_CUSTOM_ENV_VAR: 'foobar' }, ignoreProcessEnv: true })

  t.after(async () => {
    await app.close()
  })

  const { 'serviceApp:0': url } = await app.start()
  const res = await request(url + '/env')

  strictEqual(res.statusCode, 200)

  /*
    ignoreProcessEnv closes the environment, so what a worker sees is what the runtime put there:
    the caller's variable and one PLT_<ID>_URL per application, its own included. PLT_DEV,
    PLT_ENVIRONMENT and PLT_ROOT are removed -- an application branches on its own variables,
    or the decision moves into configuration where the typed context is.
  */
  deepStrictEqual(await res.body.json(), {
    A_CUSTOM_ENV_VAR: 'foobar',
    PLT_SERVICEAPP_URL: 'http://serviceApp.plt.local',
    PLT_WITH_LOGGER_URL: 'http://with-logger.plt.local',
    PLT_MULTI_PLUGIN_SERVICE_URL: 'http://multi-plugin-service.plt.local',
    PLT_DB_APP_URL: 'http://db-app.plt.local'
  })
  process.exitCode = 0
})

test('should pass global .env data to workers', async t => {
  const configFile = join(fixturesDir, 'env', 'watt.config.mjs')
  const app = await createRuntime(configFile)

  t.after(async () => {
    await app.close()
  })

  await app.start()

  const { payload } = await app.inject('hello', {
    method: 'GET',
    url: '/'
  })
  const data = JSON.parse(payload)

  deepStrictEqual(data, {
    FROM_ENV_FILE: 'true',
    FROM_MAIN_CONFIG_FILE: 'true',
    FROM_SERVICE_CONFIG_FILE: 'true',
    OVERRIDE_TEST: 'service-override'
  })
})

/*
  The declared breaking change: env blocks used to be applied over the real environment (they were
  pins); now the dotenv convention is followed and the real environment is always authoritative, over
  blocks and files alike. Blocks still apply where the real environment is silent.
*/
test('the real environment is authoritative over both env blocks', async t => {
  const configFile = join(fixturesDir, 'env', 'watt.config.mjs')
  const app = await createRuntime(configFile, null, {
    env: { OVERRIDE_TEST: 'from-real-env' },
    ignoreProcessEnv: true
  })

  t.after(async () => {
    await app.close()
  })

  await app.start()

  const { payload } = await app.inject('hello', { method: 'GET', url: '/' })
  const data = JSON.parse(payload)

  // The entry block's 'service-override' used to be pinned over this; the top rung is now inverted.
  strictEqual(data.OVERRIDE_TEST, 'from-real-env')
  strictEqual(data.FROM_SERVICE_CONFIG_FILE, 'true')
  strictEqual(data.FROM_MAIN_CONFIG_FILE, 'true')
  strictEqual(data.FROM_ENV_FILE, 'true')
})

test('should load custom env file when envFile option is provided', async t => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'plt-test-'))
  const customEnvFile = join(tmpDir, 'custom.env')

  // Set the FROM_ENV_FILE to a custom value to verify it's loaded from custom.env, not .env
  await writeFile(customEnvFile, 'FROM_ENV_FILE=from_custom_file', 'utf8')

  const configFile = join(fixturesDir, 'env', 'watt.config.mjs')
  const app = await createRuntime(configFile, null, { envFile: customEnvFile, ignoreProcessEnv: true })

  t.after(async () => {
    await app.close()
    await rm(tmpDir, { recursive: true, force: true })
  })

  await app.start()

  const { payload } = await app.inject('hello', {
    method: 'GET',
    url: '/'
  })
  const data = JSON.parse(payload)

  // Should have custom env file var instead of default .env var
  strictEqual(data.FROM_ENV_FILE, 'from_custom_file') // Custom value, not 'true' from default .env
  strictEqual(data.FROM_MAIN_CONFIG_FILE, 'true')
  strictEqual(data.FROM_SERVICE_CONFIG_FILE, 'true')
  strictEqual(data.OVERRIDE_TEST, 'service-override')
})

test('should prefer the envfile of an application over a discovered .env file', async t => {
  const root = await createTemporaryDirectory(t, 'custom-env')
  await cp(join(fixturesDir, 'env'), root, { recursive: true })
  await createDirectory(join(root, 'node_modules/@platformatic'))
  await symlink(join(import.meta.dirname, '../../../node'), join(root, 'node_modules/@platformatic/node'), 'dir')

  // The .env file of the runtime already defines FROM_ENV_FILE. The path is app-relative; it used
  // to be resolved against the runtime root.
  await writeFile(join(root, 'services/hello/custom.env'), 'FROM_ENV_FILE=application-envfile', 'utf8')
  await updateConfigFile(configurationFileIn(root), config => {
    config.applications[0].envfile = 'custom.env'
  })

  const app = await createRuntime(root)

  t.after(async () => {
    await app.close()
  })

  await app.start()

  const { payload } = await app.inject('hello', {
    method: 'GET',
    url: '/'
  })
  const data = JSON.parse(payload)

  strictEqual(data.FROM_ENV_FILE, 'application-envfile')
})

test('should prefer the .env file of an application over a discovered .env file', async t => {
  const root = await createTemporaryDirectory(t, 'custom-env')
  await cp(join(fixturesDir, 'env'), root, { recursive: true })
  await createDirectory(join(root, 'node_modules/@platformatic'))
  await symlink(join(import.meta.dirname, '../../../node'), join(root, 'node_modules/@platformatic/node'), 'dir')

  // The .env file of the runtime already defines FROM_ENV_FILE
  await writeFile(join(root, 'services/hello/.env'), 'FROM_ENV_FILE=application-env-file', 'utf8')
  const app = await createRuntime(root)

  t.after(async () => {
    await app.close()
  })

  await app.start()

  const { payload } = await app.inject('hello', {
    method: 'GET',
    url: '/'
  })
  const data = JSON.parse(payload)

  strictEqual(data.FROM_ENV_FILE, 'application-env-file')
})

test('should prefer real environment variables over the .env file of an application', async t => {
  const root = await createTemporaryDirectory(t, 'custom-env')
  await cp(join(fixturesDir, 'env'), root, { recursive: true })
  await createDirectory(join(root, 'node_modules/@platformatic'))
  await symlink(join(import.meta.dirname, '../../../node'), join(root, 'node_modules/@platformatic/node'), 'dir')

  await writeFile(join(root, 'services/hello/.env'), 'FROM_ENV_FILE=application-env-file', 'utf8')
  process.env.FROM_ENV_FILE = 'process-env'

  const app = await createRuntime(root)

  t.after(async () => {
    delete process.env.FROM_ENV_FILE
    await app.close()
  })

  await app.start()

  const { payload } = await app.inject('hello', {
    method: 'GET',
    url: '/'
  })
  const data = JSON.parse(payload)

  strictEqual(data.FROM_ENV_FILE, 'process-env')
})

test('refuses a root envfile, which is not implemented', async t => {
  const root = await createTemporaryDirectory(t, 'custom-env')
  await cp(join(fixturesDir, 'env'), root, { recursive: true })

  await updateConfigFile(configurationFileIn(root), config => {
    config.envfile = 'custom.env'
  })

  /*
    Accepting the key and ignoring it is what the legacy validation would have done here, and it is the one
    outcome a project migrating cannot detect: the file simply never loads. An entry may still
    declare an envfile -- it is only the root-level key that is gone.
  */
  await rejects(() => createRuntime(root), /must NOT have the additional property 'envfile'/)
})

/*
  The application of this fixture answers with the value its configuration saw for PLT_ENV_FILE_VALUE and with
  the value of that variable in its environment. Each copy gets a .env file in the application folder and one at
  the root, above the application: without an env file of the runtime, the application layers both, its own
  first. An env file of the runtime (--env) replaces the whole env-files rung: neither .env must contribute,
  neither to the configuration nor to the worker.
*/
async function prepareEnvFileApplications (t) {
  const root = await createTemporaryDirectory(t, 'env-file-applications')
  await cp(join(fixturesDir, 'env-file-applications'), root, { recursive: true })
  await createDirectory(join(root, 'node_modules/@platformatic'))
  await symlink(join(import.meta.dirname, '../../../service'), join(root, 'node_modules/@platformatic/service'), 'dir')

  await writeFile(join(root, '.env'), 'PLT_ENV_FILE_VALUE=from-root-env', 'utf8')
  await writeFile(join(root, 'services/echo/.env'), 'PLT_ENV_FILE_VALUE=from-application-env', 'utf8')
  await writeFile(join(root, 'given.env'), 'PLT_ENV_FILE_VALUE=from-given-env', 'utf8')
  await writeFile(join(root, 'empty.env'), '# Defines nothing\n', 'utf8')

  // The real environment is authoritative over every env file: the variable must not come from the test process
  const original = process.env.PLT_ENV_FILE_VALUE
  delete process.env.PLT_ENV_FILE_VALUE

  t.after(() => {
    if (typeof original === 'string') {
      process.env.PLT_ENV_FILE_VALUE = original
    }
  })

  return root
}

async function injectEnvFileValue (app, id = 'echo') {
  const { statusCode, payload } = await app.inject(id, { method: 'GET', url: '/' })
  strictEqual(statusCode, 200)
  return JSON.parse(payload)
}

async function startAndInjectEnvFileValue (t, app, id) {
  t.after(() => app.close())
  await app.start()

  return injectEnvFileValue(app, id)
}

test('should load an application with its own .env file when the runtime has no env file', async t => {
  const root = await prepareEnvFileApplications(t)
  const app = await createRuntime(root)

  deepStrictEqual(await startAndInjectEnvFileValue(t, app), {
    configuration: 'from-application-env',
    environment: 'from-application-env'
  })
})

test('should load an application with the env file of the runtime over its own .env file', async t => {
  const root = await prepareEnvFileApplications(t)
  const app = await createRuntime(root, null, { envFile: join(root, 'given.env') })

  deepStrictEqual(await startAndInjectEnvFileValue(t, app), {
    configuration: 'from-given-env',
    environment: 'from-given-env'
  })
})

test('should not load any discovered .env file when the env file of the runtime does not define a variable', async t => {
  const root = await prepareEnvFileApplications(t)
  const app = await createRuntime(root, null, { envFile: join(root, 'empty.env') })

  deepStrictEqual(await startAndInjectEnvFileValue(t, app), { configuration: null, environment: null })
})

test('should load a single application with the env file of the runtime', async t => {
  const root = await prepareEnvFileApplications(t)
  const app = await createRuntime(join(root, 'services/echo'), null, { envFile: join(root, 'empty.env') })

  deepStrictEqual(await startAndInjectEnvFileValue(t, app), { configuration: null, environment: null })
})

test('should restart an application with the values of the env file of the runtime after the file is removed', async t => {
  const root = await prepareEnvFileApplications(t)
  const app = await createRuntime(root, null, { envFile: join(root, 'given.env') })

  deepStrictEqual(await startAndInjectEnvFileValue(t, app), {
    configuration: 'from-given-env',
    environment: 'from-given-env'
  })

  // The new worker must neither need the file again nor fall back to the .env files of the folders
  await rm(join(root, 'given.env'))
  await app.restartApplication('echo')

  deepStrictEqual(await injectEnvFileValue(app), { configuration: 'from-given-env', environment: 'from-given-env' })
})
