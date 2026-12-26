import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, matchesGlob, posix, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SeaBuildError, SeaDependencyError, SeaNodeVersionError, SeaPathError } from '../../errors.js'

const ignoredDirectories = new Set(['node_modules', 'test', 'tests', 'fixtures', 'coverage', 'docs'])
const allowedDotfiles = new Set(['.next', '.output', '.well-known', '.platformatic-build.json'])
const ownRoot = fileURLToPath(new URL('../../../', import.meta.url))

function assetPath (path) {
  return path.split(sep).join('/')
}

function isWithin (root, path) {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function isSecret (name) {
  return name === '.env' || name.startsWith('.env.') || name.endsWith('.env') ||
    name === '.npmrc' || name === '.session-key' || /\.(?:pem|key|p12|pfx)$/i.test(name)
}

function matchesPatterns (path, patterns, includeChildren = false) {
  for (const pattern of patterns) {
    if (matchesGlob(path, pattern) || (includeChildren && path.startsWith(`${pattern}/`))) {
      return true
    }
  }
  return false
}

export function checkSeaNodeVersion () {
  const [major, minor] = process.versions.node.split('.')
  if (Number(major) < 26 || (major === '26' && Number(minor) < 15)) {
    throw new SeaNodeVersionError()
  }
}

export async function resolveSeaDependency (name, root, optional = false) {
  if (!/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name) || name === '.' || name === '..') {
    throw new SeaDependencyError(name, root)
  }
  const require = createRequire(join(root, 'package.json'))
  // A dependency can share a name with a builtin (for example string_decoder),
  // whose resolve.paths() result would otherwise be null.
  for (const searchPath of require.resolve.paths('__watt_sea_dependency__') ?? []) {
    const candidate = join(searchPath, name, 'package.json')
    try {
      await stat(candidate)
      return await realpath(dirname(candidate))
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        throw error
      }
    }
  }

  if (!optional) {
    throw new SeaDependencyError(name, root)
  }
}

// Materialize the installed graph, not a newly resolved graph. Nested package versions
// remain nested, while compatible dependencies can share a top-level installation.
export async function collectSeaAssets ({ root, output, staging, applications = [], include = [], exclude = [], omittedFiles = [], aliases = [], modes = {}, missing = [] }) {
  root = await realpath(root)
  const omitted = new Set()
  for (const path of omittedFiles) {
    try {
      omitted.add(await realpath(path))
    } catch (error) {
      // An application's external envfile may only exist on the deployment host.
      if (error.code !== 'ENOENT') {
        throw error
      }
    }
  }
  const assets = Object.create(null)
  const packages = new Map()
  const canonicalPackages = new Map()
  const resolved = []
  const manifests = []
  const pending = []

  async function collectFiles (source, destinations, project = false) {
    const sourceRoot = await realpath(source)
    const projectFiles = project || (destinations[0].startsWith('app/') && !destinations[0].includes('/node_modules/'))

    async function visit (directory, ancestors = new Set(), ignoredParent = false) {
      const actual = await realpath(directory)
      if (!isWithin(sourceRoot, actual) || ancestors.has(actual)) {
        throw new SeaPathError(directory)
      }

      const nextAncestors = new Set([...ancestors, actual])
      const entries = await readdir(directory, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))

      for (const entry of entries) {
        const path = join(directory, entry.name)
        if (isSecret(entry.name) || path === output || (staging && isWithin(staging, path))) {
          continue
        }
        if (entry.name === 'node_modules' || entry.name === '.git') {
          continue
        }
        if (projectFiles && exclude.length && matchesPatterns(assetPath(relative(root, path)), exclude)) {
          continue
        }

        const rel = assetPath(relative(sourceRoot, path))
        const names = []
        let explicitlyIncluded = false
        for (const destination of destinations) {
          const name = posix.join(destination, rel)
          names.push(name)
          if (include.length && !explicitlyIncluded) {
            const selectionPath = name.startsWith('app/') ? name.slice(4) : name
            explicitlyIncluded = matchesPatterns(selectionPath, include, true)
          }
        }

        // Declarations are build-time/editor inputs, not runtime assets, unless
        // an application explicitly needs to read them through --include.
        const declaration = entry.isFile() && /\.d\.(?:ts|mts|cts)(?:\.map)?$/.test(entry.name)
        const ignored = ignoredParent || ignoredDirectories.has(entry.name) || declaration ||
          (entry.name.startsWith('.') && !allowedDotfiles.has(entry.name))
        // An include glob can select descendants of an otherwise omitted directory.
        // Traverse it without selecting its other files.
        if (ignored && !explicitlyIncluded && !(entry.isDirectory() && include.length)) {
          continue
        }
        if (omitted.size && omitted.has(await realpath(path))) {
          continue
        }
        // Dependency links are resolved separately. Copying an individual source
        // symlink would change the parent used to resolve its relative imports.
        if (entry.isSymbolicLink()) {
          throw new SeaPathError(path)
        }

        const actualPath = await realpath(path)
        if (omitted.has(actualPath)) {
          continue
        }
        if (!isWithin(sourceRoot, actualPath)) {
          throw new SeaPathError(path)
        }
        const info = await stat(path)
        if (info.isDirectory()) {
          await visit(path, nextAncestors, ignored && !explicitlyIncluded)
        } else if (info.isFile()) {
          for (const name of names) {
            assets[name] = actualPath
            if (info.mode & 0o111) {
              modes[name] = info.mode & 0o777
            }
          }

          if (project && entry.name === 'package.json') {
            // Workspace links and relative imports must resolve to the same project files.
            const destination = posix.dirname(names[0])
            canonicalPackages.set(`app:${dirname(actualPath)}`, destination)
            manifests.push({ source: dirname(actualPath), destination })
          }
        }
      }
    }

    await visit(source)
  }

  async function reservePackage (name, source, consumer, scope) {
    source = await realpath(source)
    let nearest

    for (let directory = consumer; directory === scope || directory.startsWith(`${scope}/`); directory = posix.dirname(directory)) {
      if (posix.basename(directory) === 'node_modules') {
        continue
      }
      const installed = packages.get(posix.join(directory, 'node_modules', name))
      if (installed) {
        nearest = installed
        break
      }
    }

    if (nearest?.source === source) {
      return
    }

    const hoisted = posix.join(scope, 'node_modules', name)
    const nested = nearest || packages.has(hoisted)
    const destination = nested ? posix.join(consumer, 'node_modules', name) : hoisted
    const existing = packages.get(destination)
    if (existing) {
      if (existing.source !== source) {
        throw new SeaBuildError(`Conflicting dependency "${name}" at "${destination}".`)
      }
      return
    }

    const item = { source, destination, scope }
    const key = `${scope}:${source}`
    const canonical = canonicalPackages.get(key)
    if (canonical) {
      aliases.push([destination, canonical])
    } else {
      canonicalPackages.set(key, destination)
    }
    packages.set(destination, item)
    pending.push(item)
  }

  async function reserveDependencies (source, destination, scope) {
    const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
    const optional = pkg.optionalDependencies ?? {}
    const peers = pkg.peerDependencies ?? {}
    const dependencies = { ...peers, ...pkg.dependencies, ...optional }

    for (const name of Object.keys(dependencies).sort()) {
      const isOptional = name in optional ||
        (!(name in (pkg.dependencies ?? {})) && name in peers && pkg.peerDependenciesMeta?.[name]?.optional === true)
      const dependency = await resolveSeaDependency(name, source, isOptional)
      if (dependency) {
        if (!destination.includes('/node_modules/')) {
          resolved.push([destination, name])
        }
        await reservePackage(name, dependency, destination, scope)
      } else {
        // A linked consumer can acquire new ancestors in the bundle. Preserve its
        // failed optional lookups even when an ancestor installs the same name.
        missing.push([destination, name])
      }
    }
  }

  await collectFiles(root, ['app'], true)

  // Reserve direct dependencies before walking their children, so that a transitive
  // version cannot occupy a location required by the application's own manifest.
  manifests.sort((a, b) => a.destination.split('/').length - b.destination.split('/').length)
  for (const { source, destination } of manifests) {
    await reserveDependencies(source, destination, 'app')
  }

  for (const application of applications) {
    const applicationPath = await realpath(application.path)
    if (!isWithin(root, applicationPath) || (application.config && !isWithin(root, await realpath(application.config)))) {
      throw new SeaPathError(application.path)
    }
    if (application.config && !assets[posix.join('app', assetPath(relative(root, await realpath(application.config))))]) {
      throw new SeaBuildError(`Configuration for application "${application.id}" was excluded. Check --include and --exclude.`)
    }
    const destination = posix.join('app', assetPath(relative(root, applicationPath)))
    if (application.type && application.type !== 'unknown') {
      const source = await resolveSeaDependency(application.type, application.path)
      await reservePackage(application.type, source, destination, 'app')
    }
  }

  // The executable's launcher owns its Watt version independently of the application's
  // dependencies, including a different local wattpm installation.
  await reservePackage('wattpm', ownRoot, 'watt', 'watt')
  const copies = new Map()
  for (let index = 0; index < pending.length; index++) {
    const { source, destination, scope } = pending[index]
    const canonical = canonicalPackages.get(`${scope}:${source}`)
    if (!copies.has(canonical)) {
      copies.set(canonical, { source, destinations: [canonical] })
    }

    // Aliased modules resolve their dependencies from the canonical package.
    if (canonical === destination) {
      await reserveDependencies(source, destination, scope)
    } else {
      copies.get(canonical).destinations.push(destination)
    }
  }

  // Node resolves exports before our hook canonicalizes the URL. Select files once
  // across all paths so both the initial lookup and subsequent relative reads work.
  for (const { source, destinations } of copies.values()) {
    await collectFiles(source, destinations)
  }

  // An inner workspace can explicitly provide an optional missing from its parent.
  const optionalNames = new Set()
  for (const [, name] of missing) {
    optionalNames.add(name)
  }
  for (const [destination, name] of resolved) {
    if (optionalNames.has(name)) {
      missing.push([destination, name, false])
    }
  }

  return assets
}

export async function inspectSeaOutput (output) {
  if (process.platform === 'win32' && !output.toLowerCase().endsWith('.exe')) {
    throw new SeaBuildError('The output path must end in .exe on Windows.')
  }

  try {
    const info = await lstat(output)
    if (!info.isFile()) {
      throw new SeaBuildError(`The output path must be a regular file: ${output}`)
    }
    return true
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

async function restoreSeaOutput (output, parent, original, backup) {
  try {
    const current = await lstat(output, { bigint: true })
    if (current.ino === original.ino && current.ctimeNs === original.ctimeNs) {
      return
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
  }

  // Restore atomically on the destination filesystem, even if TMPDIR is on another volume.
  await mkdir(dirname(output), { recursive: true })
  if (await realpath(dirname(output)) !== parent) {
    throw new SeaPathError(output)
  }
  const staging = await mkdtemp(join(parent, '.watt-sea-'))
  try {
    const restored = join(staging, 'executable')
    await copyFile(backup, restored, constants.COPYFILE_FICLONE)
    await rename(restored, output)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function protectSeaOutput (output, overwrite, build) {
  if (!overwrite) {
    return build()
  }

  // Framework builds can clean dist before SEA staging begins. Keep a separate
  // copy outside the build tree, including when a build overwrites the file in place.
  const parent = await realpath(dirname(output))
  const original = await lstat(output, { bigint: true })
  const directory = await mkdtemp(join(tmpdir(), 'watt-sea-backup-'))
  const backup = join(directory, 'executable')
  let saved = false
  try {
    await copyFile(output, backup, constants.COPYFILE_FICLONE)
    saved = true
    await build()
  } finally {
    // Keep the backup for manual recovery if restoration itself fails.
    if (saved) {
      await restoreSeaOutput(output, parent, original, backup).catch(error => {
        throw new SeaBuildError(`Could not restore ${output}. Previous executable saved at ${backup}: ${error.message}`)
      })
    }
    await rm(directory, { recursive: true, force: true })
  }
}

export async function buildSea ({ root, configurationFile, output, overwrite = false, zip = false, applications, include, exclude, omittedFiles }) {
  checkSeaNodeVersion()
  if (await inspectSeaOutput(output) && !overwrite) {
    throw new SeaBuildError(`The output already exists: ${output}`)
  }

  await mkdir(dirname(output), { recursive: true })
  root = await realpath(root)
  configurationFile = await realpath(configurationFile)
  output = join(await realpath(dirname(output)), basename(output))
  const staging = await mkdtemp(join(dirname(output), '.watt-sea-'))

  try {
    const aliases = []
    const modes = {}
    const missing = []
    const assets = await collectSeaAssets({ root, output, staging, applications, include, exclude, omittedFiles, aliases, modes, missing })
    const configuration = assetPath(relative(root, configurationFile))
    if (!assets[posix.join('app', configuration)]) {
      throw new SeaPathError(configurationFile)
    }

    const manifest = join(staging, 'watt-sea.json')
    await writeFile(manifest, JSON.stringify({ version: 1, configuration: posix.join('app', configuration), aliases, modes, missing }))
    assets['watt-sea.json'] = manifest

    const main = join(staging, 'main.js')
    await writeFile(main, [
      "import { installSeaAliases } from './watt/node_modules/@platformatic/runtime/lib/sea-aliases.js'",
      "installSeaAliases(new URL('./watt-sea.json', import.meta.url))",
      "await import('./watt/node_modules/wattpm/lib/commands/sea/entrypoint.js')",
      ''
    ].join('\n'))
    const executable = join(staging, process.platform === 'win32' ? 'application.exe' : 'application')
    const config = {
      main,
      mainFormat: 'module',
      output: executable,
      useVfs: true,
      disableExperimentalSEAWarning: true
    }

    if (zip) {
      const { zipFiles } = await import('node:zlib')
      config.vfsArchive = join(staging, 'application.zip')
      const files = []
      for (const name of Object.keys(assets)) {
        files.push([assets[name], name])
      }
      await writeFile(config.vfsArchive, zipFiles(files))
    } else {
      config.assets = assets
    }

    const configFile = join(staging, 'sea.json')
    await writeFile(configFile, JSON.stringify(config))
    try {
      execFileSync(process.execPath, [`--build-sea=${configFile}`], { stdio: 'inherit' })
      if (process.platform === 'darwin') {
        execFileSync('codesign', ['--sign', '-', '--force', executable], { stdio: 'inherit' })
      }
    } catch (error) {
      throw new SeaBuildError(error.message)
    }

    // Keep an approved existing executable intact until its replacement is ready.
    // Without approval, still reject files created while the build was in progress.
    if (overwrite) {
      await rename(executable, output)
    } else {
      await copyFile(executable, output, constants.COPYFILE_EXCL)
    }
    return output
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
