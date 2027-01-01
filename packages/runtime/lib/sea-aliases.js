import { readFileSync } from 'node:fs'
import { isBuiltin, registerHooks } from 'node:module'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SeaMissingImportError, SeaMissingRequireError } from './errors.js'
import { createSeaNativeLoader, materializeDlopenPath } from './sea-native.js'

let installed = false

function checkOptionalDependency (missing, specifier, parent, root, conditions) {
  const name = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/')
  const consumers = missing.get(name)
  if (!consumers || isBuiltin(specifier)) {
    return
  }

  // A package can have a nested package.json just to switch module formats.
  // Stop at node_modules so the consumer's exclusions never affect its dependencies.
  for (let directory = dirname(parent); directory !== root; directory = dirname(directory)) {
    if (consumers.get(directory) === false) {
      return
    }
    if (consumers.has(directory)) {
      if (conditions.includes('require')) {
        throw new SeaMissingRequireError(specifier)
      }
      throw new SeaMissingImportError(name, parent)
    }
    if (basename(directory) === 'node_modules' || dirname(directory) === directory) {
      break
    }
  }
}

// Materialized dependency links must still share a module instance with their
// original target. Resolve normally first, preserving package exports and conditions,
// then canonicalize the resulting filename before Node caches the module.
export function installSeaAliases (manifestUrl, nativeDirectory) {
  if (installed) {
    return
  }

  const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'))
  const root = dirname(fileURLToPath(manifestUrl))
  const aliases = []
  for (const [from, to] of manifest.aliases ?? []) {
    aliases.push([pathToFileURL(resolve(root, from)).href + '/', pathToFileURL(resolve(root, to)).href + '/'])
  }
  aliases.sort((a, b) => b[0].length - a[0].length)

  const native = createSeaNativeLoader(root, manifest.modes, nativeDirectory)
  const missing = new Map()
  for (const [consumer, name, absent = true] of manifest.missing ?? []) {
    if (!missing.has(name)) {
      missing.set(name, new Map())
    }
    missing.get(name).set(resolve(root, consumer), absent)
  }

  registerHooks({
    resolve (specifier, context, nextResolve) {
      if (context.parentURL?.startsWith('file:')) {
        const parent = fileURLToPath(context.parentURL)
        const virtual = native.virtualize(parent)
        if (virtual !== parent) {
          context = { ...context, parentURL: pathToFileURL(virtual).href }
        }

        checkOptionalDependency(missing, specifier, virtual, root, context.conditions)
      }
      const result = nextResolve(specifier, context)

      // Node expands package imports, including conditional and wildcard targets,
      // inside nextResolve. Check the installed name before canonicalizing its URL.
      if (specifier.startsWith('#') && context.parentURL?.startsWith('file:') && result.url.startsWith('file:')) {
        const path = new URL(result.url).pathname
        const marker = '/node_modules/'
        const index = path.lastIndexOf(marker)
        if (index !== -1) {
          const target = decodeURIComponent(path.slice(index + marker.length))
          checkOptionalDependency(missing, target, fileURLToPath(context.parentURL), root, context.conditions)
        }
      }

      let url = result.url
      for (const [from, to] of aliases) {
        if (url.startsWith(from)) {
          url = to + url.slice(from.length)
          break
        }
      }

      if (url.startsWith('file:') && new URL(url).pathname.toLowerCase().endsWith('.node')) {
        return { ...result, url: pathToFileURL(native.materialize(fileURLToPath(url))).href }
      }
      return url === result.url ? result : { ...result, url }
    }
  })

  // Some native wrappers call dlopen directly instead of using require(). Leave
  // real filesystem paths alone and materialize only paths belonging to this bundle.
  const dlopen = process.dlopen
  process.dlopen = function (module, filename, ...args) {
    if (typeof filename === 'string') {
      filename = materializeDlopenPath(native, filename)
    }
    return dlopen.call(this, module, filename, ...args)
  }
  installed = true
}
