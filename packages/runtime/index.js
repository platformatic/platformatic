import { importCapabilityAndConfig, resolve, validationOptions } from '@platformatic/basic'
import {
  abstractLogger,
  ensureLoggableError,
  extractModuleFromSchemaUrl,
  findConfigurationFile,
  findRuntimeConfigurationFile,
  kMetadata,
  loadConfigurationModule,
  loadConfiguration as utilsLoadConfiguration
} from '@platformatic/foundation'
import closeWithGrace from 'close-with-grace'
import inspector from 'node:inspector'
import { resolve as resolvePath } from 'node:path'
import { transform, wrapInRuntimeConfig } from './lib/config.js'
import { NodeInspectorFlagsNotSupportedError } from './lib/errors.js'
import { Runtime } from './lib/runtime.js'
import { schema } from './lib/schema.js'
import { upgrade } from './lib/upgrade.js'

async function restartRuntime (runtime) {
  runtime.logger.info('Received SIGUSR2, restarting all applications ...')

  try {
    await runtime.restart()
  } catch (err) {
    runtime.logger.error({ err: ensureLoggableError(err) }, 'Failed to restart applications.')
  }
}

function handleSignal (runtime, config) {
  // The very first time we add a listener for SIGUSR2,
  // ignore it since it comes from close-with-grace and we want to use to restart the runtime
  function filterCloseWithGraceSIGUSR2 (event, listener) {
    if (event === 'SIGUSR2') {
      process.removeListener('SIGUSR2', listener)
      process.removeListener('newListener', filterCloseWithGraceSIGUSR2)
    }
  }

  function onTimeout (timeout) {
    runtime.logger.error(`Could not close the runtime in ${timeout} ms, aborting the process with exit code 1.`)
  }

  process.on('newListener', filterCloseWithGraceSIGUSR2)

  const cwg = closeWithGrace({ delay: config.gracefulShutdown?.runtime ?? 10000, onTimeout }, async event => {
    if (event.err instanceof Error) {
      console.error(new Error('@platformatic/runtime threw an unexpected error', { cause: event.err }))
    }
    await runtime.close()
  })

  /* c8 ignore next 3 */
  const restartListener = restartRuntime.bind(null, runtime)
  process.on('SIGUSR2', restartListener)

  runtime.on('closed', () => {
    process.removeListener('SIGUSR2', restartListener)
    cwg.uninstall()
  })
}

export async function loadConfiguration (configOrRoot, sourceOrConfig, context) {
  const { root, source } = await resolve(configOrRoot, sourceOrConfig, 'runtime')

  // Packaged applications resolve external files from the invocation directory.
  if (context?.envFileRoot && typeof context.envFile === 'string') {
    context.envFile = resolvePath(context.envFileRoot, context.envFile)
  }

  // First of all, load the configuration without any validation
  const config = await utilsLoadConfiguration(source, null, {
    root,
    envFile: context?.envFile
  })

  if (config.envfile) {
    // The context is optional, so it might not have been provided at all
    context ??= {}
    context.envFile = context.envFileRoot
      ? context.envFile ?? resolvePath(context.envFileRoot, config.envfile)
      : config.envfile
  }

  const mod = extractModuleFromSchemaUrl(config)
  if (mod?.module !== '@platformatic/runtime') {
    return wrapInRuntimeConfig(config, context)
  }

  return utilsLoadConfiguration(source, context?.schema ?? schema, {
    validationOptions,
    transform,
    upgrade,
    replaceEnv: true,
    root,
    ...context
  })
}

// Applications without the config property are resolved as when the runtime starts: by their configuration file in
// their folder, or else by detecting their type. The configuration file found is returned, since the commands load it.
async function loadApplicationCapability (application, hasEnvFile = false) {
  let configFile = application.config

  if (!configFile) {
    const fileName = await findConfigurationFile(application.path)
    configFile = fileName ? resolvePath(application.path, fileName) : null
  }

  if (!configFile) {
    const { capability } = await importCapabilityAndConfig(application.path)
    return { pkg: capability, configFile: null }
  }

  // As in the workers, when the runtime has an env file, the application must not search for a .env one
  const applicationConfig = await utilsLoadConfiguration(configFile, null, hasEnvFile ? { envFile: false } : {})
  return { pkg: await loadConfigurationModule(application.path, applicationConfig), configFile }
}

export async function loadApplicationsCommands (executableName = '', configurationFile = null, envFile) {
  const applications = {}
  const commands = {}
  const help = {}

  let config
  try {
    const file = await findRuntimeConfigurationFile(
      abstractLogger,
      process.cwd(),
      configurationFile,
      false,
      false,
      true,
      executableName
    )

    /* c8 ignore next 3 - Hard to test */
    if (!file) {
      throw new Error('No runtime configuration file found.')
    }

    config = await loadConfiguration(file, undefined, envFile === undefined ? undefined : { envFile })

    /* c8 ignore next 3 - Hard to test */
    if (!config) {
      throw new Error('No runtime configuration file found.')
    }
  } catch {
    return { applications, commands, help }
  }

  for (const application of config.applications) {
    try {
      const { pkg, configFile } = await loadApplicationCapability(
        application,
        !!(config[kMetadata].envFile || envFile)
      )

      if (pkg.createCommands) {
        const definition = await pkg.createCommands(application.id)
        // The commands receive the configuration file of the application, found when the config property is missing
        const context = configFile ? { ...application, config: configFile } : application

        for (const command of Object.keys(definition.commands)) {
          applications[command] = context
        }

        Object.assign(commands, definition.commands)
        Object.assign(help, definition.help)
      }
      /* c8 ignore next 3 - Hard to test */
    } catch {
      // No-op, ignore the application
    }
  }

  return { applications, commands, help }
}

export async function create (configOrRoot, sourceOrConfig, context) {
  const setupSignals = context?.setupSignals ?? true
  const config = await loadConfiguration(configOrRoot, sourceOrConfig, context)

  if (inspector.url() && !config[kMetadata].env.VSCODE_INSPECTOR_OPTIONS) {
    throw new NodeInspectorFlagsNotSupportedError()
  }

  const runtime = new Runtime(config, context)
  if (setupSignals) {
    handleSignal(runtime, config)
  }

  // Handle startup
  if (context?.start) {
    try {
      await runtime.init()
      if (context.reloaded) {
        runtime.logger.info('The application has been successfully reloaded.')
      }

      await runtime.start()
    } catch (err) {
      await runtime.close()
      throw err
    }
  }

  return runtime
}

export { prepareApplication, transform, wrapInRuntimeConfig } from './lib/config.js'
export * as errors from './lib/errors.js'
export { RuntimeGenerator as Generator, WrappedGenerator } from './lib/generator.js'
export { setupLoopbackMessaging } from './lib/loopback-messaging.js'
export { Runtime } from './lib/runtime.js'
export { schema } from './lib/schema.js'
export * from './lib/version.js'
export * as symbols from './lib/worker/symbols.js'
