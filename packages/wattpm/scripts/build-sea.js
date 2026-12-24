import { execaSync } from 'execa'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { zipFiles } from 'node:zlib'
import './copy-skills.js'

const { values: { zip } } = parseArgs({ options: { zip: { type: 'boolean', default: false } } })
const dist = resolve(import.meta.dirname, '../dist')
await mkdir(dist, { recursive: true })
const staging = await mkdtemp(join(dist, 'sea-'))

try {
  // Use a self-contained node_modules tree so the VFS needs no workspace symlinks.
  const app = join(staging, 'app')
  execaSync('pnpm', ['--filter', 'wattpm', '--prod', '--config.node-linker=hoisted', 'deploy', '--legacy', app], {
    stdio: 'inherit'
  })

  const entries = await readdir(app, { recursive: true, withFileTypes: true })
  const assets = Object.create(null)
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name)
    const name = relative(app, path).split(sep).join('/')
    if (entry.isFile() && !name.startsWith('node_modules/.')) {
      assets[name] = path
    }
  }

  // Node mounts either individual assets or a single ZIP alongside the SEA entry point.
  const main = join(staging, 'main.js')
  await writeFile(main, "import './bin/cli.js'\n")
  const config = join(staging, 'sea.json')
  const output = join(dist, 'watt')
  const sea = {
    main,
    mainFormat: 'module',
    output,
    useVfs: true,
    execArgv: ['--disable-warning=ExperimentalWarning'],
    disableExperimentalSEAWarning: true
  }

  if (zip) {
    sea.vfsArchive = join(staging, 'watt.zip')
    await writeFile(sea.vfsArchive, zipFiles(Object.entries(assets).map(([name, path]) => [path, name])))
  } else {
    sea.assets = assets
  }

  await writeFile(config, JSON.stringify(sea))
  execFileSync(process.execPath, [`--build-sea=${config}`], { stdio: 'inherit' })
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', '--force', output], { stdio: 'inherit' })
  }
} catch (error) {
  console.error(`Failed to build the Watt executable: ${error.message}`)
  process.exitCode = 1
} finally {
  await rm(staging, { recursive: true, force: true })
}
