import { create } from '@platformatic/runtime'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Resolve application code from the executable's mount, but resolve user-supplied
// files from the real invocation directory. Never switch cwd into the read-only VFS.
const bundle = new URL('../../../../../../', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('watt-sea.json', bundle), 'utf8'))
const { values } = parseArgs({
  options: {
    env: { type: 'string', short: 'e' },
    inspect: { type: 'boolean', short: 'i' },
    help: { type: 'boolean', short: 'h' }
  }
})

if (values.help) {
  console.log('Usage: application [--env <file>] [--inspect]\n\nStarts the embedded Watt application in production mode.')
} else {
  const configurationFile = resolve(fileURLToPath(bundle), manifest.configuration)
  try {
    // Standalone applications need the original filename when the runtime wraps them for workers.
    await create(configurationFile, undefined, {
      start: true,
      production: true,
      inspect: values.inspect,
      envFileRoot: process.cwd(),
      envFile: values.env
    })
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
