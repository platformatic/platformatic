import { getITC } from '@platformatic/globals'
import { workerData } from 'node:worker_threads'

export class SharedContext {
  constructor () {
    this.sharedContext = null
  }

  update (context, options = {}) {
    const itc = getITC()
    const internalApplicationId = workerData.internal ? workerData.applicationConfig.id : undefined
    return itc.send('updateSharedContext', { ...options, context, internalApplicationId })
  }

  get () {
    if (this.sharedContext === null) {
      const itc = getITC()
      this.sharedContext = itc.send('getSharedContext')
    }
    return this.sharedContext
  }

  _set (context) {
    this.sharedContext = context
  }
}
