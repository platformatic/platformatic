import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'

// Workers and build-time command validation must apply the same environment precedence.
export async function applyApplicationEnv (env, fallbackKeys, root, runtime, application, logger) {
  const envfile = application.envfile ? resolve(root, application.envfile) : resolve(application.path, '.env')
  logger?.debug({ envfile }, 'Loading envfile...')

  // Only runtime file defaults may be overridden by a more specific application file.
  const defaults = new Set(fallbackKeys)
  try {
    const values = parseEnv(await readFile(envfile, 'utf8'))
    for (const [key, value] of Object.entries(values)) {
      if (!(key in env) || defaults.has(key)) {
        env[key] = value
      }
    }
  } catch {
    // Application environment files are optional.
  }

  return Object.assign(env, runtime.env, application.env)
}
