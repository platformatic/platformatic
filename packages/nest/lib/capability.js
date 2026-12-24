import {
  BaseCapability,
  buildFastifyOptions,
  buildListenOptions,
  cleanBasePath,
  buildServerListenerOptions,
  createServerListener,
  ensureTrailingSlash,
  errors,
  getServerUrl,
  importFile,
  resolvePackageViaCJS
} from '@platformatic/basic'
import { sanitizeHTTPSOptions } from '@platformatic/foundation'
import { getEvents } from '@platformatic/globals'
import getPort from 'get-port'
import inject from 'light-my-request'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fixExpressWriteHeadForLightMyRequest } from './express-write-head.js'
import { pinoHttp } from 'pino-http'
import { satisfies } from 'semver'
import { version } from './schema.js'

export const supportedVersions = '^11.0.0 || ^12.0.0'

export class NestCapability extends BaseCapability {
  #basePath
  #nestjsCore
  #nestjsCli
  #isFastify
  #app
  #server
  #dispatcher

  constructor (root, config, context) {
    super('nest', version, root, config, context)
  }

  async init () {
    await super.init()

    const config = this.config

    this.#isFastify = config.nest.adapter === 'fastify'
    this.#nestjsCore = resolve(await resolvePackageViaCJS(this.root, '@nestjs/core'))
    // As @nest/cli is not exporting any file, we assume it's in the same folder of @nestjs/core.
    this.#nestjsCli = resolve(this.#nestjsCore, '../../cli/bin/nest.js')

    const nestPackage = JSON.parse(await readFile(resolve(dirname(this.#nestjsCore), 'package.json'), 'utf-8'))

    if (!this.isProduction && !satisfies(nestPackage.version, supportedVersions)) {
      throw new errors.UnsupportedVersion('@nestjs/core', nestPackage.version, supportedVersions)
    }

    this.#basePath = config.application?.basePath
      ? ensureTrailingSlash(cleanBasePath(config.application?.basePath))
      : undefined

    this.registerGlobals({ basePath: this.#basePath })

    this.subprocessForceClose = true
  }

  async start ({ listen }) {
    // Make this idempotent
    if (this.url) {
      return this.url
    }

    await super._start({ listen })

    const config = this.config
    const command = config.application.commands[this.isProduction ? 'production' : 'development']

    // In development mode, we use the Nest CLI in a children thread - Using build then start would result in a bad DX
    this.on('config', config => {
      this.#basePath = config.basePath
    })

    if (command || !this.isProduction) {
      await this.startWithCommand(command || `node ${this.#nestjsCli} start --watch --preserveWatchOutput`)

      // We use url changing as a way to notify restarts
      this.childManager.on('url', () => {
        const events = getEvents()
        events.emitAndNotify('url', this.url)
      })
    } else {
      return this.#startProduction(listen)
    }
  }

  async stop () {
    await super.stop()

    if (this.childManager) {
      return this.stopCommand()
    }

    if (this.#isFastify && this.#server) {
      return this.#server.close()
    }

    /* c8 ignore next 3 */
    if (!this.#server?.listening) {
      return
    }

    return this._closeServer(this.#server)
  }

  setClosing () {
    super.setClosing()

    if (!this.#server) return

    const closeConnections = this.runtimeConfig?.gracefulShutdown?.closeConnections !== false
    if (!closeConnections) return

    // For non-Fastify (Express) servers, add request listener to set Connection: close
    if (!this.#isFastify) {
      const self = this
      this.#server.on('request', (req, res) => {
        if (self.closing && !res.headersSent && req.httpVersionMajor !== 2) {
          res.setHeader('Connection', 'close')
        }
      })
    }

    // For Fastify, it handles Connection: close via its own hook in ServiceCapability pattern
    // but we still need to close HTTP/2 sessions
    const server = this.#isFastify ? this.#server.server : this.#server
    if (server?.closeHttp2Sessions) {
      server.closeHttp2Sessions()
    }
  }

  async build () {
    if (!this.#nestjsCore) {
      await this.init()
    }

    const config = this.config
    this.#basePath = config.application?.basePath ? cleanBasePath(config.application?.basePath) : ''

    return this.buildWithCommand(config.application.commands.build ?? `node ${this.#nestjsCli} build`, this.#basePath)
  }

  async inject (injectParams, onInject) {
    let res

    if (this.#isFastify) {
      res = await this.#server.inject(injectParams, onInject)
    } else {
      res = await inject(this.#dispatcher, injectParams, onInject)
    }

    /* c8 ignore next 3 */
    if (onInject) {
      return
    }

    // Since inject might be called from the main thread directly via ITC, let's clean it up
    const { statusCode, headers, body, payload, rawPayload } = res
    return { statusCode, headers, body, payload, rawPayload }
  }

  getMeta () {
    const hasBasePath = this.basePath || this.#basePath

    return {
      gateway: {
        tcp: typeof this.url !== 'undefined',
        url: this.url,
        prefix: this.basePath ?? this.#basePath,
        wantsAbsoluteUrls: !!hasBasePath,
        needsRootTrailingSlash: false
      }
    }
  }

  /* c8 ignore next 5 */
  async getWatchConfig () {
    return {
      enabled: false
    }
  }

  async getChildManagerContext (basePath) {
    const context = await super.getChildManagerContext(basePath)

    // In development mode we need to choose the random port in advance as the Nest CLI will start a new process
    // every time the code changes and thus we need to ensure that the port is always the same.
    if (!this.isProduction && (context.port === true || context.port === 0)) {
      context.port = await getPort()
    }

    return context
  }

  async #startProduction (listen) {
    // Listen if entrypoint
    if (this.#app && listen) {
      await this.#listen()
      return this.url
    }

    const outputDirectory = this.config.application.outputDirectory
    const { path, name } = this.config.nest.appModule
    this.verifyOutputDirectory(resolve(this.root, outputDirectory))

    // Import all the necessary modules
    const { NestFactory } = await importFile(this.#nestjsCore)
    const Adapter = await this.#importAdapter()
    const appModuleExport = await importFile(resolve(this.root, `${outputDirectory}/${path}.js`))
    const appModule = appModuleExport[name]
    const setup = await this.#importSetup()

    // Create the server
    if (this.#isFastify) {
      this.#app = await NestFactory.create(appModule, new Adapter({
        loggerInstance: this.logger,
        ...(await buildFastifyOptions(this.serverConfig))
      }))

      setup?.(this.#app)
      await this.#app.init()

      this.#server = this.#app.getInstance()
    } else {
      const httpsOptions = await sanitizeHTTPSOptions(this.serverConfig?.https)
      this.#app = await NestFactory.create(appModule, new Adapter(), httpsOptions ? { httpsOptions } : undefined)

      const instance = this.#app.getInstance()
      instance.disable('x-powered-by')
      instance.use(pinoHttp({ logger: this.logger }))
      fixExpressWriteHeadForLightMyRequest(instance)

      setup?.(this.#app)
      await this.#app.init()

      this.#server = this.#app.getHttpServer()
      this.#dispatcher = this.#server.listeners('request')[0]
    }

    if (listen) {
      await this.#listen()
    }

    await this._collectMetrics()
    return this.url
  }

  async #listen () {
    const serverOptions = this.serverConfig
    const listenOptions = buildListenOptions(serverOptions)

    const listenerOptions = buildServerListenerOptions(serverOptions)
    if (Object.keys(listenerOptions).length > 0) {
      createServerListener(false, false, listenerOptions)
    }

    await this.#app.listen(listenOptions)
    this.url = getServerUrl(this.#isFastify ? this.#server.server : this.#server)

    return this.url
  }

  async #importAdapter () {
    let adapter
    const toImport = `@nestjs/platform-${this.config.nest.adapter}`

    this.logger.debug(`Using NestJS adapter ${toImport}.`)

    try {
      adapter = await importFile(await resolvePackageViaCJS(this.root, toImport))
      return adapter[this.#isFastify ? 'FastifyAdapter' : 'ExpressAdapter']
    } catch (e) {
      throw new Error(`Cannot import the NestJS adapter. Please add ${toImport} to the dependencies and try again.`)
    }
  }

  async #importSetup () {
    const config = this.config

    if (!config.nest.setup.path) {
      return undefined
    }

    let setupModule
    let setup

    try {
      setupModule = await importFile(
        resolve(this.root, `${config.application.outputDirectory}/${config.nest.setup.path}.js`)
      )
    } catch (e) {
      throw new Error(`Cannot import the NestJS setup file: ${e.message}.`)
    }

    // This is for improved compatibility
    if (config.nest.setup.name) {
      setup = setupModule[config.setup.name]
    } else {
      setup = setupModule.default

      if (setup && typeof setup !== 'function' && typeof setup.default === 'function') {
        setup = setup.default
      }
    }

    if (typeof setup !== 'function') {
      const name = config.setup.name ? ` named ${config.setup.name}` : ''
      throw new Error(`The NestJS setup file must export a function named ${name}, but got ${typeof setup}.`)
    }

    return setup
  }
}
