import {
  ensureLoggableError,
  findConfigurationFile,
  findRuntimeConfigurationFile,
  getRoot,
  kEnvFileFallbackKeys,
  kMetadata,
  loadConfigurationFile,
  loadConfiguration as loadRawConfiguration,
  logFatalError,
  parseArgs,
  replaceEnv
} from '@platformatic/foundation'
import { create, loadConfiguration } from '@platformatic/runtime'
import { applyApplicationEnv } from '@platformatic/runtime/lib/application-env.js'
import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { SeaApplicationError, SeaBuildError } from '../errors.js'
import { buildSea, checkSeaNodeVersion, inspectSeaOutput, protectSeaOutput } from './sea/main.js'

export async function seaCommand (logger, args) {
  try {
    checkSeaNodeVersion()
    const { values, positionals } = parseArgs(args, {
      config: { type: 'string', short: 'c' },
      env: { type: 'string', short: 'e' },
      output: { type: 'string', short: 'o' },
      zip: { type: 'boolean', default: false },
      'no-build': { type: 'boolean', default: false },
      include: { type: 'string', multiple: true, default: [] },
      exclude: { type: 'string', multiple: true, default: [] }
    }, false)
    const requestedRoot = await realpath(getRoot(positionals))
    const configurationFile = await findRuntimeConfigurationFile(
      logger, requestedRoot, values.config, true, true, true, this.executableName
    )
    if (!configurationFile) {
      return
    }

    // Absolute deployment paths cannot be preserved when the executable moves.
    // Inspect the original values, not the paths resolved by runtime discovery.
    const source = await loadConfigurationFile(configurationFile)
    const topology = source.runtime ?? source
    const sourceApplications = [...(topology.applications ?? []), ...(topology.services ?? []), ...(topology.web ?? [])]
    for (const application of [{ id: 'autoload', path: topology.autoload?.path }, ...sourceApplications]) {
      if ((application.path && isAbsolute(application.path)) || (application.config && isAbsolute(application.config))) {
        throw new SeaApplicationError(application.id, 'use project-relative application and configuration paths.')
      }
    }

    const context = { build: true, production: true, envFile: values.env }
    const config = await loadConfiguration(configurationFile, undefined, context)
    const configRoot = await realpath(config[kMetadata].root)
    const configLocation = relative(requestedRoot, configRoot)
    const root = !isAbsolute(configLocation) && configLocation !== '..' && !configLocation.startsWith(`..${sep}`)
      ? requestedRoot
      : configRoot
    const buildEnv = context.envFile ? resolve(configRoot, context.envFile) : undefined

    // Obtain overwrite approval before initializing workers or building applications.
    const output = values.output
      ? resolve(values.output)
      : resolve(root, 'dist', `${basename(root)}${process.platform === 'win32' ? '.exe' : ''}`)
    let overwrite = false
    if (await inspectSeaOutput(output)) {
      if (!process.stdin.isTTY && !process.env.PLT_USER_INPUT_HANDLER) {
        throw new SeaBuildError(`The output already exists: ${output}. Overwriting requires interactive confirmation.`)
      }

      const inquirer = process.env.PLT_USER_INPUT_HANDLER
        ? await import(process.env.PLT_USER_INPUT_HANDLER)
        : (await import('inquirer')).default
      const answer = await inquirer.prompt({
        type: 'confirm',
        name: 'overwrite',
        message: `The output already exists: ${output}. Overwrite it?`,
        default: false
      })
      overwrite = answer.overwrite
      if (!overwrite) {
        logger.info('SEA build cancelled.')
        return
      }
    }

    // The source tree includes disabled applications and unused autoload mappings too.
    const omittedFiles = new Set()
    if (buildEnv) {
      omittedFiles.add(buildEnv)
    }
    if (values.env) {
      omittedFiles.add(resolve(configRoot, values.env))
    }

    for (const application of [...sourceApplications, ...Object.values(topology.autoload?.mappings ?? {})]) {
      if (application?.envfile) {
        const path = replaceEnv(application.envfile, config[kMetadata].env)
        if (path) {
          omittedFiles.add(resolve(configRoot, path))
        }
      }
    }

    for (const application of config.applications) {
      if (application.envfile) {
        omittedFiles.add(resolve(configRoot, application.envfile))
      }

      // Explicit { id, path } entries leave configuration discovery to the worker.
      if (!application.config && application.path) {
        const filename = await findConfigurationFile(application.path)
        if (filename) {
          application.config = resolve(application.path, filename)
        }
      }

      if (application.config) {
        const base = config[kMetadata].env
        const env = await applyApplicationEnv({ ...base }, base[kEnvFileFallbackKeys], configRoot, config, application)
        const raw = await loadRawConfiguration(application.config, null, { envFile: false, env, ignoreProcessEnv: true })
        if (raw.application?.commands?.production) {
          throw new SeaApplicationError(application.id, 'production commands requiring a subprocess are not supported.')
        }
      }
    }

    if (!values['no-build']) {
      await protectSeaOutput(output, overwrite, async () => {
        const runtime = await create(configurationFile, undefined, { ...context, envFile: buildEnv })
        try {
          await runtime.init()
          for (const { id } of config.applications) {
            await runtime.buildApplication(id)
          }
        } finally {
          await runtime.close(true)
        }
      })
    }

    await buildSea({
      root,
      configurationFile,
      output,
      overwrite,
      zip: values.zip,
      applications: config.applications,
      include: values.include,
      exclude: values.exclude,
      omittedFiles: [...omittedFiles]
    })
    logger.done(`Executable written to ${output}.`)
  } catch (error) {
    const reportedError = error.code ? error : new SeaBuildError(error.message)
    logFatalError(logger, { err: ensureLoggableError(reportedError) }, reportedError.message)
  }
}

export const help = {
  sea: {
    usage: 'sea [root]',
    description: 'Builds a standalone executable containing a Watt application and its installed dependencies',
    args: [{ name: 'root', description: 'Project directory (defaults to the current directory)' }],
    options: [
      { usage: '-c, --config <config>', description: 'Runtime or application configuration file' },
      { usage: '-e, --env <path>', description: 'Environment file for the build; never embedded' },
      { usage: '-o, --output <path>', description: 'Executable output path (asks before overwriting an existing file)' },
      { usage: '--zip', description: 'Opt-in ZIP compression (slow startup until the Node.js #68332 fix is released)' },
      { usage: '--no-build', description: 'Package existing build output without rebuilding applications' },
      { usage: '--include <pattern>', description: 'Include normally omitted source files (repeatable, relative to root)' },
      { usage: '--exclude <pattern>', description: 'Exclude source files (repeatable, relative to root)' }
    ]
  }
}
