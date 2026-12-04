import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { replaceFile } from './files'
import {
  claimOwnerBinding,
  clearOwnerBinding,
  getOwnerBindingChangedAt,
  getOwnerBindingFilePath,
  getOwnerBindingStamp,
  getSavedOwnerBinding,
  saveOwnerBinding,
} from './tracearrOwner'

vi.mock('./files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./files')>()

  return {
    ...actual,
    replaceFile: vi.fn(actual.replaceFile),
  }
})

let tempDir: string

function resetOwnerState() {
  const ownerState = (
    globalThis as {
      rewindarrTracearrOwner?: {
        cachedKey: string | null
        cachedOwners: Record<string, unknown>
        memoryFallback: Record<string, unknown>
        memoryRevision: number
        lastChangeAt: number
        warnedWriteError: boolean
        writeQueue: Promise<void>
      }
    }
  ).rewindarrTracearrOwner

  if (!ownerState) {
    return
  }

  ownerState.cachedKey = null
  ownerState.cachedOwners = {}
  ownerState.memoryFallback = {}
  ownerState.memoryRevision = 0
  ownerState.lastChangeAt = 0
  ownerState.warnedWriteError = false
  ownerState.writeQueue = Promise.resolve()
}

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewindarr-tracearr-owner-'))
  vi.spyOn(process, 'cwd').mockReturnValue(tempDir)
  vi.clearAllMocks()

  const actual = await vi.importActual<typeof import('./files')>('./files')

  vi.mocked(replaceFile).mockImplementation(actual.replaceFile)
  resetOwnerState()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetOwnerState()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('tracearrOwner', () => {
  it('persists and reads back bindings for multiple servers', async () => {
    await saveOwnerBinding('tracearr|http://tracearr:3000|s1', {
      identityId: 'owner-1',
      plexId: '3135018',
    })
    await saveOwnerBinding('tracearr|http://tracearr:3000|s2', {
      identityId: 'owner-2',
      plexId: '987654',
    })

    expect(getSavedOwnerBinding('tracearr|http://tracearr:3000|s1')).toEqual({
      identityId: 'owner-1',
      plexId: '3135018',
    })
    expect(getSavedOwnerBinding('tracearr|http://tracearr:3000|s2')).toEqual({
      identityId: 'owner-2',
      plexId: '987654',
    })

    const saved = JSON.parse(fs.readFileSync(getOwnerBindingFilePath(), 'utf8'))

    expect(saved).toEqual({
      version: 1,
      owners: {
        'tracearr|http://tracearr:3000|s1': {
          identityId: 'owner-1',
          plexId: '3135018',
        },
        'tracearr|http://tracearr:3000|s2': {
          identityId: 'owner-2',
          plexId: '987654',
        },
      },
    })
  })

  it('ignores malformed files and drops invalid binding entries', () => {
    const filePath = getOwnerBindingFilePath()

    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, '{not-json')
    expect(
      getSavedOwnerBinding('tracearr|http://tracearr:3000|s1'),
    ).toBeUndefined()

    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 2,
        owners: {
          'tracearr|http://tracearr:3000|s1': {
            identityId: 'owner-1',
            plexId: '3135018',
          },
        },
      }),
    )
    expect(
      getSavedOwnerBinding('tracearr|http://tracearr:3000|s1'),
    ).toBeUndefined()

    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        owners: {
          valid: { identityId: 'owner-1', plexId: '3135018' },
          emptyIdentity: { identityId: '', plexId: '3135018' },
          nonNumericPlex: { identityId: 'owner-2', plexId: 'owner-uuid' },
        },
      }),
    )

    expect(getSavedOwnerBinding('valid')).toEqual({
      identityId: 'owner-1',
      plexId: '3135018',
    })
    expect(getSavedOwnerBinding('emptyIdentity')).toBeUndefined()
    expect(getSavedOwnerBinding('nonNumericPlex')).toBeUndefined()
  })

  it('detects external file updates via the stamp and reloads from disk', async () => {
    const key = 'tracearr|http://tracearr:3000|s1'
    const initialStamp = getOwnerBindingStamp()

    await saveOwnerBinding(key, {
      identityId: 'owner-1',
      plexId: '3135018',
    })

    const savedStamp = getOwnerBindingStamp()

    expect(savedStamp).not.toBe(initialStamp)

    const filePath = getOwnerBindingFilePath()

    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        owners: {
          [key]: { identityId: 'owner-2', plexId: '123456789' },
        },
      }),
    )

    const future = new Date(Date.now() + 5_000)

    fs.utimesSync(filePath, future, future)

    expect(getOwnerBindingStamp()).not.toBe(savedStamp)
    expect(getSavedOwnerBinding(key)).toEqual({
      identityId: 'owner-2',
      plexId: '123456789',
    })
  })

  it('falls back to memory and warns once when disk writes fail', async () => {
    const key = 'tracearr|http://tracearr:3000|s1'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const stampBefore = getOwnerBindingStamp()

    vi.mocked(replaceFile).mockRejectedValue(
      Object.assign(new Error('Read-only file system'), { code: 'EROFS' }),
    )

    await saveOwnerBinding(key, {
      identityId: 'owner-1',
      plexId: '3135018',
    })
    await saveOwnerBinding('tracearr|http://tracearr:3000|s2', {
      identityId: 'owner-2',
      plexId: '654321',
    })

    expect(getSavedOwnerBinding(key)).toEqual({
      identityId: 'owner-1',
      plexId: '3135018',
    })
    expect(getSavedOwnerBinding('tracearr|http://tracearr:3000|s2')).toEqual({
      identityId: 'owner-2',
      plexId: '654321',
    })
    expect(getOwnerBindingStamp()).not.toBe(stampBefore)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent saveOwnerBinding calls across different server keys without losing entries', async () => {
    const actual = await vi.importActual<typeof import('./files')>('./files')

    let releaseFirstWrite!: () => void

    const firstWriteStarted = new Promise<void>((resolve) => {
      vi.mocked(replaceFile).mockImplementationOnce(
        async (filePath, content) => {
          resolve()
          await new Promise<void>((done) => {
            releaseFirstWrite = done
          })

          return actual.replaceFile(filePath, content)
        },
      )
    })
    const first = saveOwnerBinding('tracearr|http://tracearr:3000|s1', {
      identityId: 'owner-1',
      plexId: '3135018',
    })

    await firstWriteStarted

    const second = saveOwnerBinding('tracearr|http://tracearr:3000|s2', {
      identityId: 'owner-2',
      plexId: '987654',
    })

    releaseFirstWrite()
    await Promise.all([first, second])

    expect(getSavedOwnerBinding('tracearr|http://tracearr:3000|s1')).toEqual({
      identityId: 'owner-1',
      plexId: '3135018',
    })
    expect(getSavedOwnerBinding('tracearr|http://tracearr:3000|s2')).toEqual({
      identityId: 'owner-2',
      plexId: '987654',
    })
  })

  it('atomically claims once per owner identity and rejects competing concurrent claims', async () => {
    const key = 'tracearr|http://tracearr:3000|s1'
    const actual = await vi.importActual<typeof import('./files')>('./files')

    let releaseFirstWrite!: () => void

    const firstWriteStarted = new Promise<void>((resolve) => {
      vi.mocked(replaceFile).mockImplementationOnce(
        async (filePath, content) => {
          resolve()
          await new Promise<void>((done) => {
            releaseFirstWrite = done
          })

          return actual.replaceFile(filePath, content)
        },
      )
    })
    const first = claimOwnerBinding(key, {
      identityId: 'owner-1',
      plexId: '3135018',
    })

    await firstWriteStarted

    const competing = claimOwnerBinding(key, {
      identityId: 'owner-1',
      plexId: '999999',
    })

    releaseFirstWrite()

    await expect(first).resolves.toBe(true)
    await expect(competing).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual({
      identityId: 'owner-1',
      plexId: '3135018',
    })

    // Same identity + plexId is idempotent without rewriting
    const callsBeforeIdempotent = vi.mocked(replaceFile).mock.calls.length

    await expect(
      claimOwnerBinding(key, {
        identityId: 'owner-1',
        plexId: '3135018',
      }),
    ).resolves.toBe(true)
    expect(vi.mocked(replaceFile)).toHaveBeenCalledTimes(callsBeforeIdempotent)

    // Strict CAS rejects changing to a different identity without expectedPrevious
    await expect(
      claimOwnerBinding(key, {
        identityId: 'owner-2',
        plexId: '555555',
      }),
    ).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual({
      identityId: 'owner-1',
      plexId: '3135018',
    })

    // Replacing a different identity succeeds with matching expectedPrevious
    await expect(
      claimOwnerBinding(
        key,
        {
          identityId: 'owner-2',
          plexId: '555555',
        },
        {
          expectedPrevious: { identityId: 'owner-1', plexId: '3135018' },
        },
      ),
    ).resolves.toBe(true)
    expect(getSavedOwnerBinding(key)).toEqual({
      identityId: 'owner-2',
      plexId: '555555',
    })
  })

  it('supports compare-and-set ownership transfer, commit guards, and clearing stale bindings', async () => {
    const key = 'tracearr|http://tracearr:3000|s1'
    const otherKey = 'tracearr|http://tracearr:3000|s2'
    const original = { identityId: 'owner-1', plexId: '3135018' }
    const transferred = { identityId: 'owner-1', plexId: '999999' }
    const competingTransfer = { identityId: 'owner-1', plexId: '888888' }

    await saveOwnerBinding(key, original)
    await saveOwnerBinding(otherKey, {
      identityId: 'owner-2',
      plexId: '222222',
    })

    // canCommit false aborts before changing disk
    await expect(
      claimOwnerBinding(key, transferred, {
        expectedPrevious: original,
        canCommit: () => false,
      }),
    ).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual(original)

    // Transfer with expectedPrevious replaces original atomically
    await expect(
      claimOwnerBinding(key, transferred, { expectedPrevious: original }),
    ).resolves.toBe(true)
    expect(getSavedOwnerBinding(key)).toEqual(transferred)

    // Stale expectedPrevious cannot overwrite the transferred binding
    await expect(
      claimOwnerBinding(key, competingTransfer, { expectedPrevious: original }),
    ).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual(transferred)

    // clearOwnerBinding rejects stale expectations and clears matching ones without touching other servers
    const stampBeforeClear = getOwnerBindingStamp()

    await expect(clearOwnerBinding(key, original)).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual(transferred)

    await expect(clearOwnerBinding(key, transferred)).resolves.toBe(true)
    expect(getOwnerBindingStamp()).not.toBe(stampBeforeClear)
    expect(getSavedOwnerBinding(key)).toBeUndefined()
    expect(getSavedOwnerBinding(otherKey)).toEqual({
      identityId: 'owner-2',
      plexId: '222222',
    })

    // Works cleanly for memory-fallback entries too
    vi.mocked(replaceFile).mockRejectedValue(
      Object.assign(new Error('Read-only'), { code: 'EROFS' }),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await saveOwnerBinding('mem-only', original)
    expect(getSavedOwnerBinding('mem-only')).toEqual(original)
    await expect(clearOwnerBinding('mem-only', original)).resolves.toBe(true)
    expect(getSavedOwnerBinding('mem-only')).toBeUndefined()
  })

  it('rolls back mid-write canCommit failures and suppresses unremovable disk bindings via tombstones', async () => {
    const actual = await vi.importActual<typeof import('./files')>('./files')
    const key = 'tracearr|http://tracearr:3000|s1'
    const original = { identityId: 'owner-1', plexId: '3135018' }
    const transferred = { identityId: 'owner-1', plexId: '999999' }

    let contextValid = true

    await saveOwnerBinding(key, original)

    vi.mocked(replaceFile).mockImplementationOnce(async (filePath, content) => {
      contextValid = false

      return actual.replaceFile(filePath, content)
    })

    await expect(
      claimOwnerBinding(key, transferred, {
        expectedPrevious: original,
        canCommit: () => contextValid,
      }),
    ).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual(original)

    // clearOwnerBinding aborts when canCommit is false
    await expect(
      clearOwnerBinding(key, original, { canCommit: () => false }),
    ).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual(original)

    // clearOwnerBinding rolls back if canCommit flips during persistence
    contextValid = true
    vi.mocked(replaceFile).mockImplementationOnce(async (filePath, content) => {
      contextValid = false

      return actual.replaceFile(filePath, content)
    })
    await expect(
      clearOwnerBinding(key, original, { canCommit: () => contextValid }),
    ).resolves.toBe(false)
    expect(getSavedOwnerBinding(key)).toEqual(original)

    // When another key remains and disk replacement fails, clearOwnerBinding suppresses with a tombstone
    await saveOwnerBinding('tracearr|http://tracearr:3000|s2', {
      identityId: 'owner-2',
      plexId: '222222',
    })
    vi.mocked(replaceFile).mockRejectedValueOnce(
      Object.assign(new Error('Read-only'), { code: 'EROFS' }),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const stampBefore = getOwnerBindingStamp()

    await expect(clearOwnerBinding(key, original)).resolves.toBe(true)
    expect(getOwnerBindingStamp()).not.toBe(stampBefore)
    expect(getSavedOwnerBinding(key)).toBeUndefined()
    expect(fs.existsSync(getOwnerBindingFilePath())).toBe(true)

    // Later writable claim clears the tombstone and restores persistence
    await expect(
      claimOwnerBinding(key, transferred, { expectedPrevious: undefined }),
    ).resolves.toBe(true)
    expect(getSavedOwnerBinding(key)).toEqual(transferred)
  })

  it('tracks binding change timestamps and unlinks the last key if replaceFile fails with ENOSPC', async () => {
    const key = 'tracearr|http://tracearr:3000|s1'
    const original = { identityId: 'owner-1', plexId: '3135018' }

    expect(getOwnerBindingChangedAt()).toBe(0)

    await saveOwnerBinding(key, original)
    expect(getOwnerBindingChangedAt()).toBeGreaterThan(0)

    vi.mocked(replaceFile).mockRejectedValueOnce(
      Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(clearOwnerBinding(key, original)).resolves.toBe(true)
    expect(getSavedOwnerBinding(key)).toBeUndefined()
    expect(fs.existsSync(getOwnerBindingFilePath())).toBe(false)
    expect(getOwnerBindingChangedAt()).toBeGreaterThan(0)
  })

  it('aborts failed-write clear cleanup when canCommit flips false while replaceFile rejects', async () => {
    const key = 'tracearr|http://tracearr:3000|s1'
    const original = { identityId: 'owner-1', plexId: '3135018' }

    let contextValid = true

    await saveOwnerBinding(key, original)

    const stampBefore = getOwnerBindingStamp()

    vi.mocked(replaceFile).mockImplementationOnce(async () => {
      contextValid = false

      throw Object.assign(new Error('No space left on device'), {
        code: 'ENOSPC',
      })
    })

    await expect(
      clearOwnerBinding(key, original, { canCommit: () => contextValid }),
    ).resolves.toBe(false)
    expect(fs.existsSync(getOwnerBindingFilePath())).toBe(true)
    expect(getSavedOwnerBinding(key)).toEqual(original)
    expect(getOwnerBindingStamp()).toBe(stampBefore)
  })
})
