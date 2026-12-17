import { existsSync } from 'node:fs'
import { register } from 'node:module'
import { posix } from 'node:path'
import { getAssetKeys, getRawAsset } from 'node:sea'
import { create, MemoryProvider, ZipProvider } from 'node:vfs'
import { ZipBuffer } from 'node:zlib'

const preload = new URL(import.meta.url)
const hook = preload.searchParams.get('hook')
if (hook) {
  // The ESM loader runs in a separate thread and needs the VFS before it resolves the hook.
  preload.searchParams.delete('hook')
  register(preload)
  register(hook)
} else if (!existsSync(preload.searchParams.get('worker'))) {
  // Nested workers may start from disk even when the bundled runtime is not mounted.
  const keys = getAssetKeys()
  if (keys.includes('node:sea:vfs.zip')) {
    const archive = new ZipBuffer(Buffer.from(getRawAsset('node:sea:vfs.zip')))
    create(new ZipProvider(archive)).mount()
  } else {
    const provider = new MemoryProvider()
    for (const key of keys) {
      provider.mkdirSync(posix.dirname(key), { recursive: true })
      provider.writeFileSync(key, Buffer.from(getRawAsset(key)))
    }
    provider.setReadOnly()
    create(provider).mount()
  }
}
