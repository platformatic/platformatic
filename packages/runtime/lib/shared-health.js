// The load of each application is shared with all the workers via a SharedArrayBuffer:
// the main thread writes it once per health metrics collection and any worker reads it
// synchronously, without exchanging messages. A reader therefore never waits on its own
// event loop (or on the one of the main thread) to know how busy another application is,
// which is what makes the data usable on a per-request basis, for instance to shed load.
//
// The buffer is a table of fixed-size slots, one per application, each made of four
// unsigned 32 bit integers accessed with Atomics:
//
// - the mean event loop utilization of the workers, multiplied by kELUScale
// - the highest event loop utilization among the workers, multiplied by kELUScale
// - the number of workers the two values above were computed from
// - when the slot was written, as the low 32 bits of the epoch in milliseconds
//
// Slots are assigned on demand by the main thread and never reassigned: a reader asks for
// the slot of an application once (via ITC) and then only touches the shared memory.

const kFields = 4
const kELU = 0
const kMaxELU = 1
const kWorkers = 2
const kUpdatedAt = 3
const kELUScale = 1e6

export const kDefaultCapacity = 1024
export const kDefaultMaxAge = 5000

function scaleELU (elu) {
  if (!(elu > 0)) {
    return 0
  }

  return Math.round(Math.min(elu, 1) * kELUScale)
}

export class SharedHealthWriter {
  #view
  #capacity
  #slots

  constructor (capacity = kDefaultCapacity) {
    this.#capacity = capacity
    this.#view = new Uint32Array(new SharedArrayBuffer(capacity * kFields * Uint32Array.BYTES_PER_ELEMENT))
    this.#slots = new Map()
  }

  get buffer () {
    return this.#view.buffer
  }

  // The number of applications which have a slot, that is the ones somebody asked for
  get size () {
    return this.#slots.size
  }

  applications () {
    return this.#slots.keys()
  }

  // Returns the slot of the application, assigning one if needed, or -1 when the table is full
  getSlot (applicationId) {
    let slot = this.#slots.get(applicationId)

    if (slot === undefined) {
      if (this.#slots.size === this.#capacity) {
        return -1
      }

      slot = this.#slots.size
      this.#slots.set(applicationId, slot)
    }

    return slot
  }

  // Does nothing for an application without a slot, since nobody is reading its load
  write (applicationId, { elu, maxELU, workers }, now = Date.now()) {
    const slot = this.#slots.get(applicationId)

    if (slot === undefined) {
      return false
    }

    const offset = slot * kFields
    Atomics.store(this.#view, offset + kELU, scaleELU(elu))
    Atomics.store(this.#view, offset + kMaxELU, scaleELU(maxELU))
    Atomics.store(this.#view, offset + kWorkers, workers)
    Atomics.store(this.#view, offset + kUpdatedAt, now >>> 0)

    return true
  }
}

export class SharedHealthReader {
  #view

  constructor (buffer) {
    this.#view = new Uint32Array(buffer)
  }

  // Returns null when there is no slot or when the data is older than maxAge milliseconds:
  // a main thread which stopped collecting (or is not keeping up) must not leave the readers
  // acting forever on the last value it managed to write.
  read (slot, maxAge = kDefaultMaxAge, now = Date.now()) {
    if (!(slot >= 0)) {
      return null
    }

    const offset = slot * kFields

    // Both timestamps are truncated to 32 bits, which wrap every ~49 days: the unsigned
    // difference is still the real age, as long as that is shorter than the wrap period.
    // A slot which was never written, or a clock which moved backwards, yields a huge age.
    const age = ((now >>> 0) - Atomics.load(this.#view, offset + kUpdatedAt)) >>> 0

    if (age > maxAge) {
      return null
    }

    return {
      elu: Atomics.load(this.#view, offset + kELU) / kELUScale,
      maxELU: Atomics.load(this.#view, offset + kMaxELU) / kELUScale,
      workers: Atomics.load(this.#view, offset + kWorkers),
      updatedAt: now - age
    }
  }
}

// Creates the API exposed to the applications as globalThis.platformatic.applicationsHealth
export function createApplicationsHealth (buffer, itc) {
  const reader = new SharedHealthReader(buffer)

  return {
    async getReader (applicationId) {
      const slot = await itc.send('getApplicationHealthSlot', applicationId)

      return function readApplicationHealth (maxAge) {
        return reader.read(slot, maxAge)
      }
    }
  }
}
