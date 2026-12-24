import { ServiceCapability } from '@platformatic/service'
import { platformaticDatabase } from './application.js'
import { packageJson } from './schema.js'

export class DatabaseCapability extends ServiceCapability {
  constructor (root, config, context) {
    super(root, config, context)
    this.type = 'db'
    this.version = packageJson.version

    this.applicationFactory = this.context.applicationFactory ?? platformaticDatabase
  }

  async updateContext (context) {
    await super.updateContext(context)

    if (this.context.isProduction && this.config.types?.autogenerate) {
      this.config.types.autogenerate = false
    }
  }

  async getMeta () {
    const applicationMeta = await super.getMeta()
    const connectionString = this.config.db?.connectionString

    if (connectionString) {
      return {
        ...applicationMeta,
        connectionStrings: [connectionString]
      }
    }

    return applicationMeta
  }
}
