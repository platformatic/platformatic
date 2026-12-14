import { BaseCapability } from '@platformatic/basic'
import { version } from './version.js'

export class InternalCapability extends BaseCapability {
  constructor (root, config, context) {
    super(context.applicationId, version, root, config, { ...context, registerMetrics: false })
  }
}
