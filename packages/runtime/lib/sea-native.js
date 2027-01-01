import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isMainThread } from 'node:worker_threads'
import { SeaNativeExtractionError } from './errors.js'

let nativeDirectory

function isWithin (root, path) {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function packageRoot (root, filename) {
  let directory = dirname(filename)
  while (isWithin(root, directory)) {
    if (existsSync(join(directory, 'package.json'))) {
      return directory
    }
    if (directory === root) {
      break
    }
    directory = dirname(directory)
  }
  return dirname(filename)
}

export function getSeaNativeDirectory () {
  return nativeDirectory
}

// Normalize only for VFS lookup. Real paths must retain their Windows namespace.
export function materializeDlopenPath (loader, filename) {
  let path = filename
  if (/^\\\\\?\\UNC\\/i.test(filename)) {
    path = '\\\\' + filename.slice(8)
  } else if (/^\\\\\?\\[a-z]:\\/i.test(filename)) {
    path = filename.slice(4)
  }
  const target = loader.materialize(path)
  return target === path ? filename : target
}

function publishFile (temporary, target) {
  // A hard link publishes without replacing a library already mapped by another worker.
  try {
    linkSync(temporary, target)
    return
  } catch (error) {
    if (error.code === 'EEXIST' && lstatSync(target).isFile()) {
      return
    }
    if (!['EPERM', 'ENOTSUP', 'ENOSYS'].includes(error.code)) {
      throw error
    }
  }

  // Some network filesystems do not support hard links. Another worker may
  // already have published and loaded the file by the time the rename runs.
  try {
    renameSync(temporary, target)
  } catch (error) {
    if (!existsSync(target) || !lstatSync(target).isFile()) {
      throw error
    }
  }
}

// Workers publish complete files from private staging directories. A terminated
// worker can leave temporary files but cannot prevent another worker from retrying.
export function createSeaNativeLoader (root, modes = {}, directory) {
  const owned = !directory
  try {
    directory ??= mkdtempSync(join(tmpdir(), 'watt-native-'))
    // Workers receive the private directory created by the main thread.
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new SeaNativeExtractionError(directory, 'Invalid native extraction directory.')
    }
  } catch (error) {
    if (error.code === 'PLT_RUNTIME_SEA_NATIVE_EXTRACTION') {
      throw error
    }

    const failure = new SeaNativeExtractionError(directory ?? tmpdir(), error.message)
    failure.cause = error
    throw failure
  }

  nativeDirectory = directory
  const completed = new Set()
  const resourceCache = new Map()

  if (owned && isMainThread) {
    process.once('exit', () => {
      try {
        rmSync(directory, { recursive: true, force: true })
      } catch (error) {
        // Windows can retain mapped DLLs until the process has fully exited.
        console.error(`PLT_RUNTIME_SEA_NATIVE_CLEANUP: ${directory}: ${error.code}`)
      }
    })
  }

  function containsSharedLibraries (source) {
    if (resourceCache.has(source)) {
      return resourceCache.get(source)
    }

    const visit = directory => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === 'node_modules') {
          continue
        }
        if (entry.isDirectory()) {
          if (visit(join(directory, entry.name))) {
            return true
          }
        } else if (/\.(?:dll|dylib|so(?:\.\d+)*)$/i.test(entry.name)) {
          return true
        }
      }
      return false
    }

    const result = visit(source)
    resourceCache.set(source, result)
    return result
  }

  function copyPackage (source, temporary) {
    const visit = (from, to) => {
      mkdirSync(to, { recursive: true, mode: 0o700 })
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.name === 'node_modules') {
          continue
        }
        const path = join(from, entry.name)
        const target = join(to, entry.name)
        if (entry.isDirectory()) {
          visit(path, target)
        } else if (entry.isFile()) {
          if (existsSync(target) && lstatSync(target).isFile()) {
            continue
          }
          writeFileSync(temporary, readFileSync(path), { mode: 0o600 })
          const key = relative(root, path).split(sep).join('/')
          if (modes[key]) {
            chmodSync(temporary, modes[key] & 0o700)
          }

          publishFile(temporary, target)
          rmSync(temporary, { force: true })
        }
      }
    }
    visit(source, join(directory, relative(root, source)))
  }

  function materialize (filename) {
    if (!isWithin(root, filename)) {
      return filename
    }

    const owner = packageRoot(root, filename)
    const target = join(directory, relative(root, filename))
    if (completed.has(owner)) {
      return target
    }

    let staging
    try {
      const visited = new Set()
      const copied = []
      const visit = (source, required = false) => {
        if (visited.has(source)) {
          return
        }
        visited.add(source)
        if (required || containsSharedLibraries(source)) {
          const key = createHash('sha256').update(relative(root, source)).digest('hex')
          const marker = join(directory, `.ready-${key}`)
          if (!existsSync(marker)) {
            staging ??= mkdtempSync(join(directory, '.extract-'))
            copyPackage(source, join(staging, 'file'))
            copied.push(marker)
          }
          completed.add(source)
        }

        const manifest = join(source, 'package.json')
        if (!existsSync(manifest)) {
          return
        }
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        const require = createRequire(manifest)
        for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
          for (const search of require.resolve.paths('__watt_native_dependency__') ?? []) {
            const dependency = join(search, name)
            if (isWithin(root, dependency) && existsSync(join(dependency, 'package.json'))) {
              visit(dependency)
              break
            }
          }
        }
      }

      visit(owner, true)
      for (const marker of copied) {
        writeFileSync(marker, '', { flag: 'a', mode: 0o600 })
      }
      return target
    } catch (error) {
      completed.clear()
      const failure = new SeaNativeExtractionError(filename, error.message)
      failure.cause = error
      throw failure
    } finally {
      if (staging) {
        rmSync(staging, { recursive: true, force: true })
      }
    }
  }

  return {
    directory,
    materialize,
    virtualize (filename) {
      return isWithin(directory, filename) ? join(root, relative(directory, filename)) : filename
    }
  }
}
