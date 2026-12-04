import fs from 'fs'
import fsPromises from 'fs/promises'
import path from 'path'
import { getErrorCode, replaceFile } from './files'

export type TracearrOwnerBinding = {
  identityId: string
  plexId: string
}

type TracearrOwnerFile = {
  version: 1
  owners: Record<string, TracearrOwnerBinding>
}

type OwnerState = {
  cachedKey: string | null
  cachedOwners: Record<string, TracearrOwnerBinding>
  memoryFallback: Record<string, TracearrOwnerBinding | null>
  memoryRevision: number
  lastChangeAt: number
  warnedWriteError: boolean
  writeQueue: Promise<void>
}

const OWNER_FILE_VERSION = 1
const globalForTracearrOwner = globalThis as unknown as {
  rewindarrTracearrOwner?: OwnerState
}
const state = (globalForTracearrOwner.rewindarrTracearrOwner ??= {
  cachedKey: null,
  cachedOwners: {},
  memoryFallback: {},
  memoryRevision: 0,
  lastChangeAt: 0,
  warnedWriteError: false,
  writeQueue: Promise.resolve(),
})

function enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
  const run = state.writeQueue.then(operation, operation)

  state.writeQueue = run.then(
    () => undefined,
    () => undefined,
  )

  return run
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidBinding(value: unknown): value is TracearrOwnerBinding {
  return (
    isRecord(value) &&
    typeof value.identityId === 'string' &&
    value.identityId.length > 0 &&
    typeof value.plexId === 'string' &&
    /^\d+$/.test(value.plexId)
  )
}

function getStatKey(filePath: string): string {
  try {
    const stat = fs.statSync(filePath)

    return `${filePath}:${stat.mtimeMs}:${stat.size}:${stat.ino}`
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return `${filePath}:missing`
    }

    return `${filePath}:unreadable`
  }
}

function parseOwnerFile(raw: string): Record<string, TracearrOwnerBinding> {
  const parsed: unknown = JSON.parse(raw)

  if (
    !isRecord(parsed) ||
    parsed.version !== OWNER_FILE_VERSION ||
    !isRecord(parsed.owners)
  ) {
    return {}
  }

  const owners: Record<string, TracearrOwnerBinding> = {}

  for (const [key, entry] of Object.entries(parsed.owners)) {
    if (isValidBinding(entry)) {
      owners[key] = {
        identityId: entry.identityId,
        plexId: entry.plexId,
      }
    }
  }

  return owners
}

function readDiskOwners(
  filePath: string,
): Record<string, TracearrOwnerBinding> {
  const statKey = getStatKey(filePath)

  if (statKey.endsWith(':missing') || statKey.endsWith(':unreadable')) {
    state.cachedKey = statKey
    state.cachedOwners = {}

    return state.cachedOwners
  }

  if (state.cachedKey === statKey) {
    return state.cachedOwners
  }

  try {
    const owners = parseOwnerFile(fs.readFileSync(filePath, 'utf8'))

    state.cachedKey = statKey
    state.cachedOwners = owners

    return owners
  } catch {
    state.cachedKey = null
    state.cachedOwners = {}

    return state.cachedOwners
  }
}

function getMemoryKey(filePath: string, key: string): string {
  return `${filePath}\0${key}`
}

// Stored alongside settings in `config/` so both the Next.js proxy and app
// route handlers share the same verified Plex server owner binding.
export function getOwnerBindingFilePath(): string {
  return path.join(process.cwd(), 'config/tracearr-owner.json')
}

// Changes when the file on disk or the in-memory fallback changes, letting
// another bundle (such as Next.js proxy vs route handlers) notice updates.
export function getOwnerBindingStamp(): string {
  return `${getStatKey(getOwnerBindingFilePath())}:${state.memoryRevision}`
}

// Timestamp of the latest owner binding claim, transfer, or clear, used to
// trigger immediate admin session rechecks before the hourly interval.
export function getOwnerBindingChangedAt(): number {
  try {
    const stat = fs.statSync(getOwnerBindingFilePath())

    return Math.max(Math.floor(stat.mtimeMs), state.lastChangeAt)
  } catch {
    return state.lastChangeAt
  }
}

function getCurrentBinding(
  filePath: string,
  key: string,
  existing: Record<string, TracearrOwnerBinding>,
): TracearrOwnerBinding | undefined {
  const memoryKey = getMemoryKey(filePath, key)

  if (Object.prototype.hasOwnProperty.call(state.memoryFallback, memoryKey)) {
    return state.memoryFallback[memoryKey] ?? undefined
  }

  return existing[key]
}

// Returns the verified Plex owner binding saved for a Tracearr server key.
export function getSavedOwnerBinding(
  key: string,
): TracearrOwnerBinding | undefined {
  const filePath = getOwnerBindingFilePath()
  const memoryKey = getMemoryKey(filePath, key)

  if (Object.prototype.hasOwnProperty.call(state.memoryFallback, memoryKey)) {
    return state.memoryFallback[memoryKey] ?? undefined
  }

  return readDiskOwners(filePath)[key]
}

async function persistOwnerBinding(
  filePath: string,
  key: string,
  existing: Record<string, TracearrOwnerBinding>,
  binding: TracearrOwnerBinding,
): Promise<void> {
  const nextBinding = {
    identityId: binding.identityId,
    plexId: binding.plexId,
  }
  const payload: TracearrOwnerFile = {
    version: OWNER_FILE_VERSION,
    owners: {
      ...existing,
      [key]: nextBinding,
    },
  }

  try {
    await fsPromises.mkdir(path.dirname(filePath), { recursive: true })
    await replaceFile(filePath, JSON.stringify(payload, null, 2))
    delete state.memoryFallback[getMemoryKey(filePath, key)]
    state.cachedKey = null
    state.lastChangeAt = Date.now()
    state.memoryRevision += 1
  } catch (error) {
    state.memoryFallback[getMemoryKey(filePath, key)] = nextBinding
    state.lastChangeAt = Date.now()
    state.memoryRevision += 1

    if (!state.warnedWriteError) {
      state.warnedWriteError = true
      console.warn(
        '[TRACEARR] - Could not save Plex owner binding to disk, keeping it in memory only:',
        error,
      )
    }
  }
}

async function restoreOwnerState(
  filePath: string,
  memoryKey: string,
  key: string,
  existing: Record<string, TracearrOwnerBinding>,
  hadMemoryEntry: boolean,
  previousMemoryEntry: TracearrOwnerBinding | null | undefined,
): Promise<void> {
  const rollbackPayload: TracearrOwnerFile = {
    version: OWNER_FILE_VERSION,
    owners: existing,
  }

  try {
    await fsPromises.mkdir(path.dirname(filePath), { recursive: true })
    await replaceFile(filePath, JSON.stringify(rollbackPayload, null, 2))

    if (hadMemoryEntry) {
      state.memoryFallback[memoryKey] = previousMemoryEntry ?? null
    } else {
      delete state.memoryFallback[memoryKey]
    }
  } catch {
    state.memoryFallback[memoryKey] = hadMemoryEntry
      ? (previousMemoryEntry ?? null)
      : (existing[key] ?? null)
  }

  state.cachedKey = null
  state.lastChangeAt = Date.now()
  state.memoryRevision += 1
}

// Persists a verified Plex owner binding under a Tracearr server key, falling
// back to memory when the config directory isn't writable.
export async function saveOwnerBinding(
  key: string,
  binding: TracearrOwnerBinding,
): Promise<void> {
  if (!isValidBinding(binding)) {
    return
  }

  await enqueueWrite(async () => {
    const filePath = getOwnerBindingFilePath()

    state.cachedKey = null

    const existing = readDiskOwners(filePath)

    await persistOwnerBinding(filePath, key, existing, binding)
  })
}

function bindingsEqual(
  a?: TracearrOwnerBinding,
  b?: TracearrOwnerBinding,
): boolean {
  return !!a && !!b && a.identityId === b.identityId && a.plexId === b.plexId
}

// Atomically binds an unlinked Plex owner for a Tracearr identity once (or
// transfers from `expectedPrevious`), rolling back if `canCommit` flips during
// persistence.
export async function claimOwnerBinding(
  key: string,
  binding: TracearrOwnerBinding,
  options?: {
    expectedPrevious?: TracearrOwnerBinding
    canCommit?: () => boolean
  },
): Promise<boolean> {
  if (!isValidBinding(binding)) {
    return false
  }

  return enqueueWrite(async () => {
    if (options?.canCommit && !options.canCommit()) {
      return false
    }

    const filePath = getOwnerBindingFilePath()

    state.cachedKey = null

    const existing = readDiskOwners(filePath)
    const memoryKey = getMemoryKey(filePath, key)
    const hadMemoryEntry = Object.prototype.hasOwnProperty.call(
      state.memoryFallback,
      memoryKey,
    )
    const previousMemoryEntry = state.memoryFallback[memoryKey]
    const current = getCurrentBinding(filePath, key, existing)

    if (bindingsEqual(current, binding)) {
      return true
    }

    const matchesExpected = options?.expectedPrevious
      ? bindingsEqual(current, options.expectedPrevious)
      : current === undefined

    if (!matchesExpected) {
      return false
    }

    await persistOwnerBinding(filePath, key, existing, binding)

    if (options?.canCommit && !options.canCommit()) {
      await restoreOwnerState(
        filePath,
        memoryKey,
        key,
        existing,
        hadMemoryEntry,
        previousMemoryEntry,
      )

      return false
    }

    return true
  })
}

// Removes a saved owner binding only if it still matches `expected`, rolling
// back if `canCommit` flips during persistence or suppressing via an unlinked
// / tombstone state if disk cleanup fails.
export async function clearOwnerBinding(
  key: string,
  expected: TracearrOwnerBinding,
  options?: {
    canCommit?: () => boolean
  },
): Promise<boolean> {
  if (!isValidBinding(expected)) {
    return false
  }

  return enqueueWrite(async () => {
    if (options?.canCommit && !options.canCommit()) {
      return false
    }

    const filePath = getOwnerBindingFilePath()

    state.cachedKey = null

    const existing = readDiskOwners(filePath)
    const memoryKey = getMemoryKey(filePath, key)
    const hadMemoryEntry = Object.prototype.hasOwnProperty.call(
      state.memoryFallback,
      memoryKey,
    )
    const previousMemoryEntry = state.memoryFallback[memoryKey]
    const current = getCurrentBinding(filePath, key, existing)

    if (!bindingsEqual(current, expected)) {
      return false
    }

    if (Object.prototype.hasOwnProperty.call(existing, key)) {
      const { [key]: _removed, ...rest } = existing
      const payload: TracearrOwnerFile = {
        version: OWNER_FILE_VERSION,
        owners: rest,
      }

      try {
        await fsPromises.mkdir(path.dirname(filePath), { recursive: true })
        await replaceFile(filePath, JSON.stringify(payload, null, 2))

        if (options?.canCommit && !options.canCommit()) {
          await restoreOwnerState(
            filePath,
            memoryKey,
            key,
            existing,
            hadMemoryEntry,
            previousMemoryEntry,
          )

          return false
        }

        delete state.memoryFallback[memoryKey]
        state.cachedKey = null
        state.lastChangeAt = Date.now()
        state.memoryRevision += 1

        return true
      } catch (error) {
        if (options?.canCommit && !options.canCommit()) {
          return false
        }

        if (Object.keys(rest).length === 0) {
          await fsPromises.unlink(filePath).catch(() => undefined)
        }

        state.memoryFallback[memoryKey] = null
        state.lastChangeAt = Date.now()
        state.memoryRevision += 1

        if (!state.warnedWriteError) {
          state.warnedWriteError = true
          console.warn(
            '[TRACEARR] - Could not clear Plex owner binding on disk, suppressing it in memory:',
            error,
          )
        }

        return true
      }
    }

    delete state.memoryFallback[memoryKey]
    state.lastChangeAt = Date.now()
    state.memoryRevision += 1

    return true
  })
}
