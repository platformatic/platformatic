import { readFile } from 'node:fs/promises'
import si from 'systeminformation'

async function readNumberFromCgroupFile (path) {
  try {
    const raw = (await readFile(path, 'utf8')).trim()
    if (raw === 'max') return null
    return Number(raw)
  } catch {
    return null
  }
}

async function readCgroupMemoryStat (path, name) {
  try {
    const stats = await readFile(path, 'utf8')
    for (const line of stats.split('\n')) {
      const [statName, value] = line.split(' ')
      if (statName === name) return Number(value)
    }
  } catch {}
  return 0
}

async function getCgroupV2MemoryInfo () {
  let [total, used, inactiveFilesSize] = await Promise.all([
    readNumberFromCgroupFile('/sys/fs/cgroup/memory.max'),
    readNumberFromCgroupFile('/sys/fs/cgroup/memory.current'),
    readCgroupMemoryStat('/sys/fs/cgroup/memory.stat', 'inactive_file')
  ])
  if (total == null && used == null) return null

  // Linux drops inactive cached files when the container needs memory
  if (used !== null) {
    used = Math.max(0, used - inactiveFilesSize)
  }

  if (total === null) {
    const mem = await si.mem()
    total = mem.total
  }

  return { scope: 'cgroup-v2', used, total }
}

async function getCgroupV1MemoryInfo () {
  let [total, used, inactiveFilesSize] = await Promise.all([
    readNumberFromCgroupFile('/sys/fs/cgroup/memory/memory.limit_in_bytes'),
    readNumberFromCgroupFile('/sys/fs/cgroup/memory/memory.usage_in_bytes'),
    readCgroupMemoryStat('/sys/fs/cgroup/memory/memory.stat', 'total_inactive_file')
  ])
  if (total == null && used == null) return null

  if (used !== null) {
    used = Math.max(0, used - inactiveFilesSize)
  }

  // Some v1 setups report 9.22e18 (≈unlimited)
  if (total === null || total > 1e18) {
    const mem = await si.mem()
    total = mem.total
  }

  return { scope: 'cgroup-v1', used, total }
}

async function readHostMemoryInfo () {
  const mem = await si.mem()
  return { scope: 'host', used: mem.active, total: mem.total }
}

export async function getMemoryInfo (options = {}) {
  const scope = options.scope

  if (scope === 'cgroup-v2') {
    return getCgroupV2MemoryInfo()
  }
  if (scope === 'cgroup-v1') {
    return getCgroupV1MemoryInfo()
  }
  if (scope === 'host') {
    return readHostMemoryInfo()
  }

  let memInfo = await getCgroupV2MemoryInfo()

  if (!memInfo) {
    memInfo = await getCgroupV1MemoryInfo()
  }
  if (!memInfo) {
    memInfo = await readHostMemoryInfo()
  }

  return memInfo
}
