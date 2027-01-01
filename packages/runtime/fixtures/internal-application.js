import { getMessaging, getPrometheus, getSharedContext, getUndiciThreadInterceptor } from '@platformatic/globals'
import { InternalCapability } from '../lib/internal-capability.js'

class FixtureCapability extends InternalCapability {
  async _start () {
    const { state } = this.config
    const optional = { throwOnMissing: false }
    if (this.metricsRegistry || getPrometheus(optional) || !getUndiciThreadInterceptor(optional)) {
      Atomics.add(state, 3, 1)
    }

    const messaging = getMessaging()
    messaging.handle('id', () => this.applicationId)
    messaging.handle('context', async ({ context, overwrite }) => {
      const shared = getSharedContext()
      if (context) {
        await shared.update(context, { overwrite })
      }

      return shared.get()
    })
    if (this.config.peer) {
      const peer = await messaging.send(this.config.peer, 'id')
      if (peer === this.config.peer) {
        Atomics.add(state, 5, 1)
      }
    }

    messaging.handle('roundtrip', data => messaging.send('main', 'echo', data))
    messaging.handle('notify', () => Atomics.add(state, 4, 1))

    Atomics.add(state, 0, 1)
    this.timer = setInterval(() => {
      if (Atomics.compareExchange(state, 2, 1, 0) === 1) {
        process.exit(1)
      }

      // Keep the event loop busy until the supervisor starts a replacement.
      if (Atomics.load(state, 2) === 2 && Atomics.load(state, 0) === 1) {
        Atomics.wait(state, 2, 2, 50)
      }
    }, 10)
  }

  async _stop () {
    clearInterval(this.timer)
    Atomics.add(this.config.state, 1, 1)
  }

  async updateMetricsConfig () {
    Atomics.add(this.config.state, 3, 1)
  }

  async getMetrics () {
    Atomics.add(this.config.state, 3, 1)
    return []
  }
}

export function create (root, config, context) {
  return new FixtureCapability(root, config, context)
}
