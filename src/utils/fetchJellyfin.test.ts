import { Settings } from '@/types/settings'
import { cloneDeep } from 'lodash'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import {
  getJellyfinLibraryAccess,
  getJellyfinLibraryNames,
  hasJellyfinApiKey,
  toAccessByUser,
  toLibraryNames,
} from './fetchJellyfin'
import getSettings from './getSettings'
import { getSnapshot, saveSnapshot } from './sourceSnapshot'

vi.mock('./getSettings', () => ({ default: vi.fn() }))
// A failed request would otherwise skip Jellyfin in the tests after it
vi.mock('./hostBackoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hostBackoff')>()),
  isHostDown: vi.fn(),
  markHostDown: vi.fn(),
}))
vi.mock('./sourceSnapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sourceSnapshot')>()),
  getSnapshot: vi.fn(),
  saveSnapshot: vi.fn(),
}))

const fetchMock = vi.fn()
const FOLDERS = [
  { ItemId: 'f137a2dd21bbc1b99aa5c0f6bf02a805', Name: 'Movies' },
  { ItemId: 'ABEBC196-CC1B-8BBF-6F8B-B5CA7B5AD6F1', Name: 'Anime Movies' },
  { Name: 'No ID' },
]
const USERS = [
  { Id: 'admin', Policy: { EnableAllFolders: true, EnabledFolders: [] } },
  {
    Id: 'EECCD007-2D56-4582-98FC-1EB02F4AC421',
    Policy: {
      EnableAllFolders: false,
      EnabledFolders: ['f137a2dd21bbc1b99aa5c0f6bf02a805'],
    },
  },
]

function testSettings(): Settings {
  const settings = cloneDeep(DEFAULT_SETTINGS)

  settings.connection.mediaServerType = 'jellyfin'
  settings.connection.jellyfinUrl = 'http://jellyfin:8096/'
  settings.connection.jellyfinApiKey = 'jellyfin-key'

  return settings
}

function route(answers: Record<string, unknown>) {
  fetchMock.mockImplementation(async (input: string) => {
    const path = new URL(input).pathname

    return path in answers
      ? Response.json(answers[path])
      : new Response('Not found', { status: 404 })
  })
}

beforeEach(() => {
  // The module keeps its answers on globalThis, which would leak between tests
  ;(
    globalThis as { rewindarrJellyfin?: Map<string, unknown> }
  ).rewindarrJellyfin?.clear()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(getSettings).mockReturnValue(testSettings())
  vi.mocked(getSnapshot).mockReset()
  vi.mocked(saveSnapshot).mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('toLibraryNames', () => {
  it('names each library by its ID without dashes', () => {
    expect(toLibraryNames(FOLDERS)).toEqual({
      f137a2dd21bbc1b99aa5c0f6bf02a805: 'Movies',
      abebc196cc1b8bbf6f8bb5ca7b5ad6f1: 'Anime Movies',
    })
  })
})

describe('toAccessByUser', () => {
  it("gives each user's libraries, or every one", () => {
    expect(
      toAccessByUser([...USERS, { Policy: {} }, { Id: 'nobody' }]),
    ).toEqual({
      admin: 'all',
      eeccd0072d56458298fc1eb02f4ac421: ['f137a2dd21bbc1b99aa5c0f6bf02a805'],
      nobody: [],
    })
  })
})

describe('hasJellyfinApiKey', () => {
  it('needs Jellyfin as the media server, with a URL and a key', () => {
    const settings = testSettings()

    expect(hasJellyfinApiKey(settings)).toBe(true)

    settings.connection.mediaServerType = 'plex'

    expect(hasJellyfinApiKey(settings)).toBe(false)

    settings.connection.mediaServerType = 'jellyfin'
    settings.connection.jellyfinApiKey = ''

    expect(hasJellyfinApiKey(settings)).toBe(false)
  })
})

describe('getJellyfinLibraryNames', () => {
  it('asks Jellyfin with the API key, and saves the answer', async () => {
    route({ '/Library/VirtualFolders': FOLDERS })

    await expect(getJellyfinLibraryNames()).resolves.toEqual({
      f137a2dd21bbc1b99aa5c0f6bf02a805: 'Movies',
      abebc196cc1b8bbf6f8bb5ca7b5ad6f1: 'Anime Movies',
    })

    const [input, init] = fetchMock.mock.calls[0]

    expect(input).toBe('http://jellyfin:8096/Library/VirtualFolders')
    expect(init.headers.Authorization).toBe('MediaBrowser Token="jellyfin-key"')
    expect(init.redirect).toBe('manual')
    expect(saveSnapshot).toHaveBeenCalledWith(
      'jellyfin|http://jellyfin:8096|libraries',
      expect.any(Object),
    )
  })

  it('shares one request between callers', async () => {
    route({ '/Library/VirtualFolders': FOLDERS })

    await Promise.all([getJellyfinLibraryNames(), getJellyfinLibraryNames()])
    await getJellyfinLibraryNames()

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('gives the saved names while Jellyfin is down', async () => {
    const saved = { f137a2dd21bbc1b99aa5c0f6bf02a805: 'Movies' }

    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    vi.mocked(getSnapshot).mockResolvedValue(saved)

    await expect(getJellyfinLibraryNames()).resolves.toEqual(saved)
  })

  it('asks nothing without an API key', async () => {
    const settings = testSettings()

    settings.connection.jellyfinApiKey = ''
    vi.mocked(getSettings).mockReturnValue(settings)

    await expect(getJellyfinLibraryNames()).resolves.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('getJellyfinLibraryAccess', () => {
  it("gives a user's libraries, whichever way their ID is written", async () => {
    route({ '/Users': USERS })

    await expect(
      getJellyfinLibraryAccess('eeccd007-2d56-4582-98fc-1eb02f4ac421'),
    ).resolves.toEqual(['f137a2dd21bbc1b99aa5c0f6bf02a805'])
    await expect(getJellyfinLibraryAccess('admin')).resolves.toBe('all')
    // Every user's came in one request
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('gives no libraries to a user Jellyfin does not list', async () => {
    route({ '/Users': USERS })

    await expect(getJellyfinLibraryAccess('stranger')).resolves.toEqual([])
  })

  it('is null when Jellyfin fails and nothing was saved', async () => {
    route({})

    await expect(getJellyfinLibraryAccess('admin')).resolves.toBeNull()
  })
})
