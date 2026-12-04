import type { Play } from '@/types/playHistory'
import { Settings } from '@/types/settings'
import { cloneDeep } from 'lodash'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import type { PlaysSnapshot } from './playHistoryFile'

vi.mock('./getSettings', () => ({ default: vi.fn() }))
// A failed request would otherwise skip Tracearr until it's checked again
vi.mock('./hostBackoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hostBackoff')>()),
  isHostDown: vi.fn(),
  markHostDown: vi.fn(),
}))
vi.mock('./sourceSnapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sourceSnapshot')>()),
  dropStaleSnapshots: vi.fn(),
  getSnapshot: vi.fn(),
  hasSnapshot: vi.fn(),
  saveSnapshot: vi.fn(),
}))
vi.mock('./playHistoryFile', () => ({
  getHistoryFilePath: () => '/app/config/play-history.json.gz',
  readHistoryFile: vi.fn(async () => new Map()),
  writeHistoryFile: vi.fn(async () => undefined),
}))
vi.mock('./tracearrOwner', () => ({
  claimOwnerBinding: vi.fn(async () => true),
  clearOwnerBinding: vi.fn(async () => true),
  getOwnerBindingStamp: vi.fn(() => 'missing:0'),
  getSavedOwnerBinding: vi.fn(),
}))

const fetchMock = vi.fn()

type Handlers = Record<string, (url: URL) => unknown>

function setup(savedServerId = '', otherServerIds: string[] = []) {
  const settings: Settings = cloneDeep(DEFAULT_SETTINGS)

  settings.connection.statisticsSource = 'tracearr'
  settings.connection.tracearrUrl = 'http://tracearr:3000'
  settings.connection.tracearrApiKey = 'key'
  settings.connection.tracearrServerId = savedServerId
  settings.connection.tracearrOtherServerIds = otherServerIds

  return settings
}

function plexServer(id: string) {
  return {
    server_id: id,
    server_name: `Server ${id}`,
    server_type: 'plex',
  }
}

function jellyfinServer(id: string) {
  return { ...plexServer(id), server_type: 'jellyfin' }
}

function user(serverId: string, extra = {}) {
  return {
    id: 'u1',
    username: 'jane',
    identity_name: 'Jane',
    email: 'jane@example.com',
    plex_account_id: '42',
    accounts: [
      {
        server_id: serverId,
        username: 'jane',
        external_user_id: '42',
        removed_at: null,
      },
    ],
    ...extra,
  }
}

function route(handlers: Handlers) {
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input)
    const handler = handlers[url.pathname.replace('/api/v2/public/', '')]

    return handler
      ? Response.json(handler(url))
      : new Response('Not found', { status: 404 })
  })
}

function requestsTo(path: string) {
  return fetchMock.mock.calls.filter(([input]) =>
    new URL(input).pathname.endsWith(`/${path}`),
  )
}

async function load(savedServerId = '', otherServerIds: string[] = []) {
  const { default: getSettings } = await import('./getSettings')

  vi.mocked(getSettings).mockReturnValue(setup(savedServerId, otherServerIds))

  return import('./fetchTracearr')
}

beforeEach(async () => {
  // The module keeps its state on globalThis, which outlives resetModules
  delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr
  delete (globalThis as { rewindarrPlayHistory?: unknown }).rewindarrPlayHistory
  vi.resetModules()

  // Mocked modules outlive resetModules too, so a test's answers would leak
  const backoff = await import('./hostBackoff')
  const owner = await import('./tracearrOwner')
  const snapshot = await import('./sourceSnapshot')

  vi.mocked(backoff.isHostDown).mockReset()
  vi.mocked(backoff.markHostDown).mockReset()
  vi.mocked(owner.claimOwnerBinding).mockReset()
  vi.mocked(owner.claimOwnerBinding).mockResolvedValue(true)
  vi.mocked(owner.clearOwnerBinding).mockReset()
  vi.mocked(owner.clearOwnerBinding).mockResolvedValue(true)
  vi.mocked(owner.getOwnerBindingStamp).mockReset()
  vi.mocked(owner.getOwnerBindingStamp).mockReturnValue('missing:0')
  vi.mocked(owner.getSavedOwnerBinding).mockReset()
  vi.mocked(snapshot.getSnapshot).mockReset()
  vi.mocked(snapshot.saveSnapshot).mockReset()
  vi.mocked(snapshot.dropStaleSnapshots).mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  fetchMock.mockReset()
})

describe('pagination', () => {
  function pagedUsers(nextCursor: (url: URL) => string | null): Handlers {
    return {
      servers: () => ({ data: [plexServer('s1')] }),
      users: (url) => ({
        data: [user('s1')],
        meta: { nextCursor: nextCursor(url), pageSize: 100 },
      }),
    }
  }

  it('reads every page until there is no cursor', async () => {
    route(
      pagedUsers((url) => {
        const cursor = url.searchParams.get('cursor')

        return cursor === 'page2' ? null : cursor ? 'page2' : 'page1'
      }),
    )

    const { getTracearrServerUsers } = await load()

    await expect(getTracearrServerUsers()).resolves.toHaveLength(3)
    expect(requestsTo('users')).toHaveLength(3)
  })

  it('stops when a cursor repeats', async () => {
    route(pagedUsers(() => 'same'))

    const { getTracearrServerUsers } = await load()
    const users = await getTracearrServerUsers()

    expect(users.length).toBeGreaterThan(0)
    expect(requestsTo('users')).toHaveLength(2)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('repeated a pagination cursor'),
    )
  })

  it('stops after a maximum number of pages', async () => {
    let page = 0

    route(pagedUsers(() => `cursor-${page++}`))

    const { getTracearrServerUsers } = await load()

    await expect(getTracearrServerUsers()).resolves.not.toHaveLength(0)
    expect(requestsTo('users')).toHaveLength(5000)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('more than 5000 pages'),
    )
  })

  it('gives up when paging takes too long', async () => {
    let page = 0
    let now = Date.now()

    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60 * 1000))
    route(pagedUsers(() => `cursor-${page++}`))

    const { getTracearrServerUsers } = await load()

    await expect(getTracearrServerUsers()).resolves.toEqual([])
    expect(requestsTo('users').length).toBeLessThan(30)
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('took longer than 20 minutes'),
    )
  })

  it('treats a page without a list of items as a failure', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => ({ error: 'Something went wrong' }),
    })

    const { getTracearrServerUsers } = await load()

    await expect(getTracearrServerUsers()).resolves.toEqual([])
  })
})

describe('users', () => {
  it('skips a user without accounts', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => ({
        data: [user('s1', { accounts: undefined }), user('s1')],
        meta: { nextCursor: null, pageSize: 100 },
      }),
    })

    const { getTracearrServerUsers } = await load()
    const users = await getTracearrServerUsers()

    expect(users).toHaveLength(1)
    expect(users[0].userId).toBe('42')
  })
})

describe('while Tracearr is down', () => {
  const KEY = 'tracearr|http://tracearr:3000|s1'
  const savedUser = {
    identityId: 'u1',
    userId: '42',
    username: 'jane',
    friendlyName: 'Jane',
    email: '',
    isAdmin: false,
  }

  it('skips its requests', async () => {
    const { getTracearrServerUsers } = await load('s1')
    const { isHostDown } = await import('./hostBackoff')

    vi.mocked(isHostDown).mockReturnValue(true)

    await getTracearrServerUsers()

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is marked down when it does not answer, or its proxy says so', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    fetchMock.mockResolvedValueOnce(new Response('', { status: 504 }))

    const { default: fetchTracearr } = await load('s1')
    const { markHostDown } = await import('./hostBackoff')

    await fetchTracearr('servers')
    await fetchTracearr('libraries')

    expect(vi.mocked(markHostDown).mock.calls).toEqual([
      ['http://tracearr:3000'],
      ['http://tracearr:3000'],
    ])
  })

  it('saves the users without their emails', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => ({
        data: [user('s1')],
        meta: { nextCursor: null, pageSize: 100 },
      }),
    })

    const { getTracearrServerUsers } = await load('s1')
    const { saveSnapshot } = await import('./sourceSnapshot')
    const users = await getTracearrServerUsers()

    expect(users[0].email).toBe('jane@example.com')
    expect(saveSnapshot).toHaveBeenCalledWith(`${KEY}|users`, [savedUser])
  })

  it('lists the saved users', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    const { getTracearrServerUsers } = await load('s1')
    const { getSnapshot } = await import('./sourceSnapshot')

    vi.mocked(getSnapshot).mockResolvedValue([savedUser])

    await expect(getTracearrServerUsers()).resolves.toEqual([savedUser])
    expect(getSnapshot).toHaveBeenCalledWith(
      `${KEY}|users`,
      expect.any(Function),
    )
  })

  it('does not check membership against the saved users', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    const { getTracearrUser } = await load('s1')
    const { getSnapshot } = await import('./sourceSnapshot')

    vi.mocked(getSnapshot).mockResolvedValue([savedUser])

    await expect(getTracearrUser('42')).resolves.toBeNull()
  })

  it('shows the saved libraries, and saves the ones it reads', async () => {
    const rollup = {
      server_id: 's1',
      server_type: 'plex',
      library_id: 'l1',
      item_count: 3,
      movie_count: 3,
      episode_count: 0,
      show_count: 0,
      track_count: 0,
      total_file_size: 1,
    }

    route({
      servers: () => ({ data: [plexServer('s1')] }),
      libraries: () => ({ data: [{ ...rollup, name: 'Films' }] }),
    })

    const { getTracearrLibraries } = await load('s1')
    const { getSnapshot, saveSnapshot } = await import('./sourceSnapshot')

    await getTracearrLibraries()

    // Only the fields the rollups are read from
    expect(saveSnapshot).toHaveBeenCalledWith(`${KEY}|libraries`, [rollup])

    fetchMock.mockReset()
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    vi.mocked(getSnapshot).mockResolvedValue([rollup])

    // The cached rollups expire, and the saved ones take over
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.advanceTimersByTime(10 * 60 * 1000)

    const libraries = await getTracearrLibraries()

    expect(libraries.map((library) => library.count)).toEqual(['3'])
  })

  describe('item lookups', () => {
    const media = {
      ids: { imdb: 'tt5753856', tmdb: 70523, tvdb: 334824 },
      year: 2017,
    }

    it("saves the item's IDs and year", async () => {
      route({
        servers: () => ({ data: [plexServer('s1')] }),
        'media/m1': () => ({
          id: 'm1',
          year: 2017,
          imdb_id: 'tt5753856',
          tmdb_id: 70523,
          tvdb_id: 334824,
          availability: [{ server_id: 's1', removed_at: null }],
        }),
      })

      const { getTracearrMedia } = await load('s1')
      const { saveSnapshot } = await import('./sourceSnapshot')

      await getTracearrMedia('m1')

      expect(saveSnapshot).toHaveBeenCalledWith(`${KEY}|media|m1`, media)
    })

    it("returns the item's saved IDs and year", async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'))

      const { getTracearrMedia } = await load('s1')
      const { getSnapshot } = await import('./sourceSnapshot')

      vi.mocked(getSnapshot).mockResolvedValue(media)

      await expect(getTracearrMedia('m1')).resolves.toEqual({
        isDeleted: false,
        ...media,
      })
      expect(getSnapshot).toHaveBeenCalledWith(
        `${KEY}|media|m1`,
        expect.any(Function),
      )
    })
  })
})

describe('getTracearrUser', () => {
  function usersRoute(users: unknown[]): Handlers {
    return {
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => ({
        data: users,
        meta: { nextCursor: null, pageSize: 100 },
      }),
    }
  }

  it('finds a user by their Plex ID', async () => {
    route(usersRoute([user('s1')]))

    const { getTracearrUser } = await load()

    await expect(getTracearrUser('42')).resolves.toMatchObject({
      userId: '42',
    })
    await expect(getTracearrUser('7')).resolves.toBeUndefined()
  })

  it('omits an unlinked Plex owner from server users and exact user lookups', async () => {
    route({
      servers: () => ({
        data: [plexServer('s1'), plexServer('s2'), jellyfinServer('s3')],
      }),
      users: () => ({
        data: [
          user('s1', {
            id: 'owner-uuid',
            username: 'tracearr-local-login',
            identity_name: 'Owner Name',
            email: 'Owner@Example.com',
            plex_account_id: null,
            accounts: [
              {
                server_id: 's3',
                server_type: 'jellyfin',
                username: 'jf-owner',
                external_user_id: 'jf-123',
                removed_at: null,
              },
              {
                server_id: 's1',
                server_type: 'plex',
                username: 'PlexOwner',
                external_user_id: '1',
                removed_at: null,
              },
              {
                server_id: 's2',
                server_type: 'plex',
                username: 'OtherServerUser',
                external_user_id: '3135018',
                removed_at: null,
              },
            ],
          }),
        ],
        meta: { nextCursor: null, pageSize: 100 },
      }),
    })

    const { getTracearrServerUsers, getTracearrUser } = await load('s1')

    await expect(getTracearrServerUsers()).resolves.toEqual([])
    await expect(getTracearrUser('owner-uuid')).resolves.toBeUndefined()
    await expect(getTracearrUser('3135018')).resolves.toBeUndefined()
    await expect(getTracearrUser('jf-123')).resolves.toBeUndefined()
  })

  it('finds a single claimable Plex owner via getClaimableTracearrOwner and supports fresh lookups', async () => {
    const owner = await import('./tracearrOwner')

    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          email: 'Owner@Example.com',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
        user('s1', {
          id: 'member-uuid',
          plex_account_id: '42',
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'member',
              external_user_id: '42',
              removed_at: null,
            },
          ],
        }),
      ]),
    )

    const { getClaimableTracearrOwner, getTracearrServerUsers } =
      await load('s1')

    await expect(getClaimableTracearrOwner('3135018')).resolves.toEqual({
      status: 'found',
      owner: {
        historyKey: 'tracearr|http://tracearr:3000|s1',
        serverId: 's1',
        identityId: 'owner-uuid',
        resolvedFromSavedBinding: false,
      },
    })
    // Native members cannot claim the owner slot
    await expect(getClaimableTracearrOwner('42')).resolves.toEqual({
      status: 'none',
    })

    // Fresh lookup bypasses the cached users list when the roster changes
    await getTracearrServerUsers()
    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid-2',
          email: 'Owner2@Example.com',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner2',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
      ]),
    )
    await expect(
      getClaimableTracearrOwner('3135018', { fresh: true }),
    ).resolves.toEqual({
      status: 'found',
      owner: {
        historyKey: 'tracearr|http://tracearr:3000|s1',
        serverId: 's1',
        identityId: 'owner-uuid-2',
        resolvedFromSavedBinding: false,
      },
    })

    // Saved-bound owner surfaces its storedBinding and provenance
    const bound = await (async () => {
      vi.resetModules()
      delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr

      return load('s1')
    })()

    vi.mocked(owner.getSavedOwnerBinding).mockReturnValue({
      identityId: 'owner-uuid',
      plexId: '3135018',
    })
    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
      ]),
    )
    await expect(bound.getClaimableTracearrOwner('999999')).resolves.toEqual({
      status: 'found',
      owner: {
        historyKey: 'tracearr|http://tracearr:3000|s1',
        serverId: 's1',
        identityId: 'owner-uuid',
        storedBinding: { identityId: 'owner-uuid', plexId: '3135018' },
        resolvedFromSavedBinding: true,
      },
    })

    // Even when savedOwner collides with a regular member or points at an old identity,
    // storedBinding is still exposed with resolvedFromSavedBinding: false for strict CAS
    const collidingTransfer = await (async () => {
      vi.resetModules()
      delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr

      return load('s1')
    })()

    vi.mocked(owner.getSavedOwnerBinding).mockReturnValue({
      identityId: 'old-owner-uuid',
      plexId: '3135018',
    })
    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
        user('s1', {
          id: 'member-uuid',
          plex_account_id: '3135018',
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'member',
              external_user_id: '3135018',
              removed_at: null,
            },
          ],
        }),
      ]),
    )
    await expect(
      collidingTransfer.getClaimableTracearrOwner('999999'),
    ).resolves.toEqual({
      status: 'found',
      owner: {
        historyKey: 'tracearr|http://tracearr:3000|s1',
        serverId: 's1',
        identityId: 'owner-uuid',
        storedBinding: { identityId: 'old-owner-uuid', plexId: '3135018' },
        resolvedFromSavedBinding: false,
      },
    })

    const multiple = await (async () => {
      vi.resetModules()
      delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr

      return load()
    })()

    vi.mocked(owner.getSavedOwnerBinding).mockReturnValue(undefined)
    route(
      usersRoute([
        user('s1', {
          id: 'owner-1',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'Owner1',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
        user('s1', {
          id: 'owner-2',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'Owner2',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
      ]),
    )
    await expect(
      multiple.getClaimableTracearrOwner('3135018'),
    ).resolves.toEqual({ status: 'none' })

    const incomplete = await (async () => {
      vi.resetModules()
      delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr

      return load()
    })()

    route({
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => ({
        data: [
          user('s1', {
            id: 'owner-uuid',
            plex_account_id: null,
            accounts: [
              {
                server_id: 's1',
                server_type: 'plex',
                username: 'PlexOwner',
                external_user_id: '1',
                removed_at: null,
              },
            ],
          }),
        ],
        meta: { nextCursor: 'same-cursor', pageSize: 100 },
      }),
    })
    await expect(
      incomplete.getClaimableTracearrOwner('3135018'),
    ).resolves.toEqual({ status: 'unavailable' })
  })

  it('restores a bound Plex owner with their plexId and ignores stale or conflicting bindings', async () => {
    const owner = await import('./tracearrOwner')

    vi.mocked(owner.getSavedOwnerBinding).mockReturnValue({
      identityId: 'owner-uuid',
      plexId: '3135018',
    })
    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          email: 'owner@example.com',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
      ]),
    )

    const { getTracearrServerUsers, getTracearrUser } = await load()

    await expect(getTracearrServerUsers()).resolves.toEqual([
      {
        identityId: 'owner-uuid',
        userId: '3135018',
        username: 'PlexOwner',
        friendlyName: 'Jane',
        email: 'owner@example.com',
        isAdmin: true,
      },
    ])
    await expect(getTracearrUser('3135018')).resolves.toMatchObject({
      identityId: 'owner-uuid',
      userId: '3135018',
      isAdmin: true,
      fromSavedBinding: true,
    })

    // A conflicting active member keeps the saved binding from shadowing them
    const conflict = await (async () => {
      vi.resetModules()
      delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr

      return load()
    })()

    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
        user('s1', {
          id: 'member-uuid',
          plex_account_id: '3135018',
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'member',
              external_user_id: '3135018',
              removed_at: null,
            },
          ],
        }),
      ]),
    )
    await expect(
      conflict.getTracearrUser('3135018'),
    ).resolves.not.toHaveProperty('fromSavedBinding')

    // Removed owner accounts are never restored by a saved binding
    const removed = await (async () => {
      vi.resetModules()
      delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr

      return load()
    })()

    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              removed_at: '2026-10-01T00:00:00.000Z',
            },
          ],
        }),
      ]),
    )
    await expect(removed.getTracearrUser('3135018')).resolves.toBeUndefined()

    // Incomplete rosters must never apply saved owner bindings
    const incomplete = await (async () => {
      vi.resetModules()
      delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr

      return load()
    })()

    vi.mocked(owner.getSavedOwnerBinding).mockReturnValue({
      identityId: 'owner-uuid',
      plexId: '3135018',
    })
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => ({
        data: [
          user('s1', {
            id: 'owner-uuid',
            plex_account_id: null,
            accounts: [
              {
                server_id: 's1',
                server_type: 'plex',
                username: 'PlexOwner',
                external_user_id: '1',
                removed_at: null,
              },
            ],
          }),
        ],
        meta: { nextCursor: 'same-cursor', pageSize: 100 },
      }),
    })
    await expect(incomplete.getTracearrUser('3135018')).resolves.toBeNull()
  })

  it('prefers account-level plex_account_id over identity-level plex_account_id', async () => {
    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          plex_account_id: '999999',
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              plex_account_id: '3135018',
              removed_at: null,
            },
          ],
        }),
      ]),
    )

    const { getTracearrServerUsers, getTracearrUser } = await load()

    await expect(getTracearrServerUsers()).resolves.toEqual([
      expect.objectContaining({
        identityId: 'owner-uuid',
        userId: '3135018',
        isAdmin: true,
      }),
    ])
    await expect(getTracearrUser('3135018')).resolves.toMatchObject({
      identityId: 'owner-uuid',
      userId: '3135018',
      isAdmin: true,
    })
    await expect(getTracearrUser('999999')).resolves.toBeUndefined()
  })

  it('claimTracearrOwner and clearTracearrOwner update cache atomically and stamp changes reload users', async () => {
    const owner = await import('./tracearrOwner')

    let saved: { identityId: string; plexId: string } | undefined
    let stamp = 'missing:0'

    vi.mocked(owner.getOwnerBindingStamp).mockImplementation(() => stamp)
    vi.mocked(owner.getSavedOwnerBinding).mockImplementation(() => saved)
    vi.mocked(owner.claimOwnerBinding).mockImplementation(
      async (_key, binding, options) => {
        if (options?.canCommit && !options.canCommit()) {
          return false
        }

        if (options?.expectedPrevious) {
          if (
            saved?.identityId !== options.expectedPrevious.identityId ||
            saved?.plexId !== options.expectedPrevious.plexId
          ) {
            return false
          }
        } else if (
          saved &&
          saved.identityId === binding.identityId &&
          saved.plexId !== binding.plexId
        ) {
          return false
        }

        saved = binding
        stamp = `disk:${stamp.split(':')[1] === '0' ? '1' : 'next'}`

        return true
      },
    )
    vi.mocked(owner.clearOwnerBinding).mockImplementation(
      async (_key, expected) => {
        if (
          saved?.identityId !== expected.identityId ||
          saved?.plexId !== expected.plexId
        ) {
          return false
        }

        saved = undefined
        stamp = 'disk:cleared'

        return true
      },
    )
    route(
      usersRoute([
        user('s1', {
          id: 'owner-uuid',
          plex_account_id: null,
          accounts: [
            {
              server_id: 's1',
              server_type: 'plex',
              username: 'PlexOwner',
              external_user_id: '1',
              removed_at: null,
            },
          ],
        }),
      ]),
    )

    const { claimTracearrOwner, clearTracearrOwner, getTracearrUser } =
      await load('s1')
    const historyKey = 'tracearr|http://tracearr:3000|s1'

    await expect(getTracearrUser('3135018')).resolves.toBeUndefined()

    await expect(
      claimTracearrOwner(historyKey, 'owner-uuid', '3135018', {
        canCommit: () => true,
      }),
    ).resolves.toBe(true)
    expect(owner.claimOwnerBinding).toHaveBeenCalledWith(
      historyKey,
      { identityId: 'owner-uuid', plexId: '3135018' },
      expect.objectContaining({ canCommit: expect.any(Function) }),
    )
    await expect(
      claimTracearrOwner(historyKey, 'owner-uuid', '999999'),
    ).resolves.toBe(false)
    await expect(getTracearrUser('3135018')).resolves.toMatchObject({
      identityId: 'owner-uuid',
      userId: '3135018',
      isAdmin: true,
    })

    // Transfer with matching expectedPrevious succeeds
    await expect(
      claimTracearrOwner(historyKey, 'owner-uuid', '999999', {
        expectedPrevious: { identityId: 'owner-uuid', plexId: '3135018' },
      }),
    ).resolves.toBe(true)
    await expect(getTracearrUser('999999')).resolves.toMatchObject({
      userId: '999999',
      isAdmin: true,
    })
    await expect(getTracearrUser('3135018')).resolves.toBeUndefined()

    // clearTracearrOwner removes matching binding, forwards options, and invalidates cache
    const clearOptions = { canCommit: () => true }

    await expect(
      clearTracearrOwner(
        historyKey,
        {
          identityId: 'owner-uuid',
          plexId: '999999',
        },
        clearOptions,
      ),
    ).resolves.toBe(true)
    expect(owner.clearOwnerBinding).toHaveBeenCalledWith(
      historyKey,
      { identityId: 'owner-uuid', plexId: '999999' },
      clearOptions,
    )
    await expect(getTracearrUser('999999')).resolves.toBeUndefined()

    // External writes in another bundle change only the stamp and invalidate cache
    saved = { identityId: 'owner-uuid', plexId: '888777' }
    stamp = 'disk:2'
    await expect(getTracearrUser('888777')).resolves.toMatchObject({
      userId: '888777',
      isAdmin: true,
    })
  })

  it('does not find a user removed from the server', async () => {
    const [account] = user('s1').accounts

    route(
      usersRoute([
        user('s1', {
          accounts: [{ ...account, removed_at: '2026-10-01T00:00:00.000Z' }],
        }),
      ]),
    )

    const { getTracearrUser } = await load()

    await expect(getTracearrUser('42')).resolves.toBeUndefined()
  })

  it('is null when Tracearr does not answer', async () => {
    route({ servers: () => ({ data: [plexServer('s1')] }) })

    const { getTracearrUser } = await load()

    await expect(getTracearrUser('42')).resolves.toBeNull()
  })

  // Each page has its own user, and the cursor decides how paging ends
  function pagedUsersRoute(nextCursor: (page: number) => string | null) {
    let page = 0

    route({
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => {
        const current = page++

        return {
          data: [
            user('s1', {
              id: `u${current}`,
              plex_account_id: String(current),
              accounts: [
                {
                  server_id: 's1',
                  username: `user${current}`,
                  external_user_id: String(current),
                  removed_at: null,
                },
              ],
            }),
          ],
          meta: { nextCursor: nextCursor(current), pageSize: 100 },
        }
      },
    })
  }

  it('is null for an unlisted user when a cursor repeats and does not save the snapshot', async () => {
    const { saveSnapshot } = await import('./sourceSnapshot')

    pagedUsersRoute(() => 'same')

    const { getTracearrUser, getTracearrServerUsers } = await load()

    // The page after the repeat was never read
    await expect(getTracearrUser('2')).resolves.toBeNull()
    await expect(getTracearrUser('1')).resolves.toMatchObject({ userId: '1' })
    await expect(getTracearrServerUsers()).resolves.toHaveLength(2)
    expect(saveSnapshot).not.toHaveBeenCalled()
  })

  it('is null for an unlisted user at the page limit', async () => {
    pagedUsersRoute((page) => `cursor-${page}`)

    const { getTracearrUser } = await load()

    await expect(getTracearrUser('999999')).resolves.toBeNull()
    await expect(getTracearrUser('4999')).resolves.toMatchObject({
      userId: '4999',
    })
  })

  it('is null for an unlisted user when paging takes too long', async () => {
    let now = Date.now()

    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60 * 1000))
    pagedUsersRoute((page) => `cursor-${page}`)

    const { getTracearrUser } = await load()

    await expect(getTracearrUser('999999')).resolves.toBeNull()
  })

  it('is undefined for an unlisted user once every page was read', async () => {
    pagedUsersRoute((page) => (page < 2 ? `cursor-${page}` : null))

    const { getTracearrUser } = await load()

    await expect(getTracearrUser('7')).resolves.toBeUndefined()
    await expect(getTracearrUser('2')).resolves.toMatchObject({ userId: '2' })
  })
})

describe('server selection', () => {
  function usersFor(serverId: string, servers: unknown[]): Handlers {
    return {
      servers: () => ({ data: servers }),
      users: () => ({
        data: [user(serverId)],
        meta: { nextCursor: null, pageSize: 100 },
      }),
    }
  }

  it('uses the saved Plex server', async () => {
    route(usersFor('s2', [plexServer('s1'), plexServer('s2')]))

    const { getTracearrServerUsers } = await load('s2')

    await expect(getTracearrServerUsers()).resolves.toHaveLength(1)
  })

  it('falls back to the only Plex server when the saved one is gone', async () => {
    route(usersFor('s1', [plexServer('s1')]))

    const { getTracearrServerUsers } = await load('gone')

    await expect(getTracearrServerUsers()).resolves.toHaveLength(1)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("saved server 'gone' no longer exists"),
    )
  })

  it('warns about a missing saved server only once', async () => {
    route(usersFor('s1', [plexServer('s1')]))

    const { getTracearrServerUsers, getTracearrLibraries } = await load('gone')

    await getTracearrServerUsers()
    await getTracearrLibraries()

    expect(console.warn).toHaveBeenCalledTimes(1)
  })

  it('does not guess between several Plex servers', async () => {
    route(usersFor('s1', [plexServer('s1'), plexServer('s2')]))

    const { getTracearrServerUsers } = await load('gone')

    await expect(getTracearrServerUsers()).resolves.toEqual([])
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('No server selected'),
    )
  })

  it('keeps using the only Plex server for settings saved without a choice', async () => {
    route(usersFor('s1', [plexServer('s1'), jellyfinServer('s2')]))

    const { getTracearrServerUsers } = await load()

    await expect(getTracearrServerUsers()).resolves.toHaveLength(1)
  })

  it('leaves out Emby servers', async () => {
    const { selectServer, toServerOptions } = await load()
    const servers = [
      plexServer('s1'),
      { ...plexServer('s2'), server_type: 'emby' },
    ] as Parameters<typeof selectServer>[0]

    expect(selectServer(servers, '')?.server_id).toBe('s1')
    expect(selectServer(servers, 's2')).toBeUndefined()
    expect(toServerOptions(servers)).toEqual([
      { server_id: 's1', server_name: 'Server s1', server_type: 'plex' },
    ])
  })

  it('ignores a servers response without a list', async () => {
    route({ servers: () => ({ error: 'nope' }) })

    const { getTracearrServerUsers } = await load()

    await expect(getTracearrServerUsers()).resolves.toEqual([])
  })
})

describe('Jellyfin', () => {
  it("lists users by Jellyfin's ID, without telling admins apart", async () => {
    route({
      servers: () => ({ data: [plexServer('s1'), jellyfinServer('s2')] }),
      users: () => ({
        data: [
          user('s2', {
            plex_account_id: null,
            accounts: [
              {
                server_id: 's2',
                username: 'jane',
                external_user_id: 'EECCD007-2D56-4582-98FC-1EB02F4AC421',
                removed_at: null,
              },
            ],
          }),
        ],
        meta: { nextCursor: null, pageSize: 100 },
      }),
    })

    const { getTracearrServerUsers, getTracearrUser } = await load('s2')

    await expect(getTracearrServerUsers()).resolves.toEqual([
      expect.objectContaining({
        userId: 'eeccd0072d56458298fc1eb02f4ac421',
        isAdmin: null,
      }),
    ])
    await expect(
      getTracearrUser('eeccd0072d56458298fc1eb02f4ac421'),
    ).resolves.toMatchObject({ username: 'jane' })
  })
})

describe('isTracearrReachable', () => {
  const servers = () => ({ data: [plexServer('s1')] })
  const libraries = () => ({ data: [] })

  it('is reachable when Tracearr lists its servers and libraries', async () => {
    route({ servers, libraries })

    const { isTracearrReachable } = await load()

    await expect(isTracearrReachable()).resolves.toBe(true)
  })

  it('is reachable without any Plex server, which is a setup problem', async () => {
    route({ servers: () => ({ data: [] }), libraries })

    const { isTracearrReachable } = await load()

    await expect(isTracearrReachable()).resolves.toBe(true)
  })

  it('is unreachable when Tracearr fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    const { isTracearrReachable } = await load()

    await expect(isTracearrReachable()).resolves.toBe(false)
  })

  it('is unreachable when the answer is not a server list', async () => {
    route({ servers: () => ({ error: 'nope' }), libraries })

    const { isTracearrReachable } = await load()

    await expect(isTracearrReachable()).resolves.toBe(false)
  })

  it('is unreachable when the libraries request fails, even with the server list cached', async () => {
    route({ servers, users: () => ({ data: [], meta: { nextCursor: null } }) })

    const {
      getTracearrServerUsers,
      getTracearrLibraries,
      isTracearrReachable,
    } = await load()

    // Something else already loaded and cached the server list
    await getTracearrServerUsers()

    await expect(isTracearrReachable()).resolves.toBe(false)
    // The libraries on show are the fallback ones, not Tracearr's
    expect(
      (await getTracearrLibraries()).map((library) => library.count),
    ).toEqual(['0', '0', '0'])
  })

  it('is unreachable when the libraries are not a list', async () => {
    route({ servers, libraries: () => ({ error: 'nope' }) })

    const { isTracearrReachable } = await load()

    await expect(isTracearrReachable()).resolves.toBe(false)
  })

  it('does not keep a failure, so it recovers once Tracearr is back', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    const { isTracearrReachable } = await load()

    await expect(isTracearrReachable()).resolves.toBe(false)

    route({ servers, libraries })

    await expect(isTracearrReachable()).resolves.toBe(true)
  })

  it('goes unreachable once the cached lists expire and Tracearr is down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    route({ servers, libraries })

    const { isTracearrReachable } = await load()

    await expect(isTracearrReachable()).resolves.toBe(true)

    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    // The libraries on show still come from the same cached response
    vi.advanceTimersByTime(60 * 1000)

    await expect(isTracearrReachable()).resolves.toBe(true)

    vi.advanceTimersByTime(5 * 60 * 1000)

    await expect(isTracearrReachable()).resolves.toBe(false)
  })

  it('shares its requests with the libraries', async () => {
    route({ servers, libraries })

    const { getTracearrLibraries, isTracearrReachable } = await load()

    await Promise.all([getTracearrLibraries(), isTracearrReachable()])

    expect(requestsTo('servers')).toHaveLength(1)
    expect(requestsTo('libraries')).toHaveLength(1)
  })

  it('is unreachable immediately when the host is backed off', async () => {
    route({ servers, libraries })

    const { isHostDown } = await import('./hostBackoff')
    const { getTracearrLibraries, isTracearrReachable } = await load()

    await getTracearrLibraries()
    vi.mocked(isHostDown).mockReturnValue(true)

    await expect(isTracearrReachable()).resolves.toBe(false)
    expect(requestsTo('servers')).toHaveLength(1)
    expect(requestsTo('libraries')).toHaveLength(1)
  })
})

describe('malformed responses', () => {
  it('falls back to empty libraries when the libraries are not a list', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      libraries: () => ({ error: 'nope' }),
    })

    const { getTracearrLibraries } = await load()
    const libraries = await getTracearrLibraries()

    expect(libraries.map((library) => library.count)).toEqual(['0', '0', '0'])
  })

  it('does not mark media as deleted without availability', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      'media/m1': () => ({ id: 'm1' }),
    })

    const { getTracearrMedia } = await load()

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: false,
    })
  })

  it('does not mark media as deleted when availability is not a list', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      'media/m1': () => ({ id: 'm1', availability: {} }),
    })

    const { getTracearrMedia } = await load()

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: false,
    })
  })

  it('marks media as deleted once it is removed everywhere', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      'media/m1': () => ({
        id: 'm1',
        availability: [{ server_id: 's1', removed_at: '2026-01-01' }],
      }),
    })

    const { getTracearrMedia } = await load()

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: true,
    })
  })

  it('marks media as deleted when the synced server never had it', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      libraries: () => ({
        data: [{ server_id: 's1', library_id: 'l1', item_count: 1 }],
      }),
      'media/m1': () => ({
        id: 'm1',
        availability: [{ server_id: 's2', removed_at: null }],
      }),
    })

    const { getTracearrMedia } = await load()

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: true,
    })
  })

  it('gives the rating key of the newest item still on the server', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      'media/m1': () => ({
        id: 'm1',
        availability: [
          { server_id: 's1', rating_key: '10', removed_at: '2026-10-31' },
          {
            server_id: 's1',
            rating_key: '20',
            added_at: '2026-09-01',
            removed_at: null,
          },
          {
            server_id: 's1',
            rating_key: '30',
            added_at: '2026-10-31',
            removed_at: null,
          },
          { server_id: 's2', rating_key: 'abc', removed_at: null },
        ],
      }),
    })

    const { getTracearrMedia } = await load()

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: false,
      ratingKey: 30,
    })
  })

  it('does not mark media as deleted before the libraries are synced', async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      libraries: () => ({ data: [] }),
      'media/m1': () => ({ id: 'm1', availability: [] }),
    })

    const { getTracearrMedia } = await load()

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: false,
    })
  })

  it("reads the item's own IDs and year", async () => {
    route({
      servers: () => ({ data: [plexServer('s1')] }),
      'media/m1': () => ({
        id: 'm1',
        year: 2017,
        imdb_id: 'tt5753856',
        tmdb_id: 70523,
        tvdb_id: 334824,
        availability: [{ server_id: 's1', removed_at: null }],
      }),
    })

    const { getTracearrMedia } = await load()

    await expect(getTracearrMedia('m1')).resolves.toEqual({
      isDeleted: false,
      ids: { imdb: 'tt5753856', tmdb: 70523, tvdb: 334824 },
      year: 2017,
    })
  })
})

describe('repeated item lookups', () => {
  const handlers: Handlers = {
    servers: () => ({ data: [plexServer('s1')] }),
    'media/m1': () => ({
      id: 'm1',
      tmdb_id: 70523,
      availability: [{ server_id: 's1', removed_at: null }],
    }),
    'media/m2': () => ({
      id: 'm2',
      tmdb_id: 1399,
      availability: [{ server_id: 's1', removed_at: null }],
    }),
  }

  it('looks each item up once for every caller', async () => {
    route(handlers)

    const { getTracearrMedia } = await load('s1')
    const lookups = await Promise.all([
      getTracearrMedia('m1'),
      getTracearrMedia('m1'),
      getTracearrMedia('m2'),
    ])

    await getTracearrMedia('m1')

    expect(lookups.map((media) => media.ids?.tmdb)).toEqual([
      70523, 70523, 1399,
    ])
    expect(requestsTo('media/m1')).toHaveLength(1)
    expect(requestsTo('media/m2')).toHaveLength(1)
  })

  it('looks the item up again after 5 minutes', async () => {
    route(handlers)
    vi.useFakeTimers({ toFake: ['Date'] })

    const { getTracearrMedia } = await load('s1')

    await getTracearrMedia('m1')
    vi.advanceTimersByTime(4 * 60 * 1000)
    await getTracearrMedia('m1')

    expect(requestsTo('media/m1')).toHaveLength(1)

    vi.advanceTimersByTime(2 * 60 * 1000)
    await getTracearrMedia('m1')

    expect(requestsTo('media/m1')).toHaveLength(2)
  })

  it('asks again after a failed lookup', async () => {
    let isDown = true

    route({
      ...handlers,
      'media/m1': (url) => {
        if (isDown) {
          throw new TypeError('fetch failed')
        }

        return handlers['media/m1'](url)
      },
    })

    const { getTracearrMedia } = await load('s1')

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: false,
      ids: undefined,
    })

    isDown = false

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      ids: { tmdb: 70523 },
    })
    expect(requestsTo('media/m1')).toHaveLength(2)
  })

  // Like the one Next.js throws from fetch to mark a route dynamic, which goes
  // on to Next.js instead of counting as a failed lookup
  it('asks again after a lookup that threw', async () => {
    let isDynamic = true

    route({
      ...handlers,
      'media/m1': (url) => {
        if (isDynamic) {
          throw Object.assign(new Error('Dynamic server usage'), {
            digest: 'DYNAMIC_SERVER_USAGE',
          })
        }

        return handlers['media/m1'](url)
      },
    })

    const { getTracearrMedia } = await load('s1')

    await expect(getTracearrMedia('m1')).rejects.toMatchObject({
      digest: 'DYNAMIC_SERVER_USAGE',
    })

    isDynamic = false

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      ids: { tmdb: 70523 },
    })
    expect(requestsTo('media/m1')).toHaveLength(2)
  })

  it('looks the item up again for another server', async () => {
    route({
      ...handlers,
      servers: () => ({ data: [plexServer('s1'), plexServer('s2')] }),
    })

    const { getTracearrMedia } = await load('s1')
    const { default: getSettings } = await import('./getSettings')

    await getTracearrMedia('m1')
    vi.mocked(getSettings).mockReturnValue(setup('s2'))
    await getTracearrMedia('m1')

    expect(requestsTo('media/m1')).toHaveLength(2)
  })
})

describe('getTracearrFirstPlay', () => {
  const DAY = 24 * 60 * 60 * 1000
  const firstPlayAt = Date.parse('2021-03-15T20:00:00.000Z')
  // More than a page, so the search has to narrow the window
  const dailyPlays = Array.from(
    { length: 600 },
    (_, i) => firstPlayAt + i * DAY,
  )

  // An episode of The Office, or a movie when it has a title of its own
  function record(startedAt: number, movieTitle?: string) {
    return {
      id: String(startedAt),
      server_id: 's1',
      started_at: new Date(startedAt).toISOString(),
      media_type: movieTitle ? 'movie' : 'episode',
      media_title: movieTitle ?? 'Pilot',
      show_title: movieTitle ? null : 'The Office',
      artist_name: null,
      user: { id: 'u1', avatar_url: null },
    }
  }

  // Like Tracearr, the newest plays between `since` and `until`. The server
  // and the user have the same plays.
  function historyRoute(
    playTimes: number[],
    {
      movieTitles = {},
      history,
    }: {
      movieTitles?: Record<number, string>
      history?: (url: URL) => unknown
    } = {},
  ): Handlers {
    return {
      servers: () => ({ data: [plexServer('s1')] }),
      users: () => ({
        data: [user('s1')],
        meta: { nextCursor: null, pageSize: 100 },
      }),
      history:
        history ??
        ((url) => {
          const since = url.searchParams.get('since')
          const until = url.searchParams.get('until')
          const pageSize = Number(url.searchParams.get('pageSize'))
          const plays = playTimes
            .filter(
              (time) =>
                (!since || time >= Date.parse(since)) &&
                (!until || time <= Date.parse(until)),
            )
            .sort((a, b) => b - a)

          return {
            data: plays
              .slice(0, pageSize)
              .map((time) => record(time, movieTitles[time])),
            meta: {
              nextCursor: plays.length > pageSize ? 'next' : null,
              pageSize,
            },
          }
        }),
    }
  }

  function historyRequests(byUser: boolean) {
    return requestsTo('history')
      .map(([input]) => new URL(input))
      .filter((url) => url.searchParams.has('user_id') === byUser)
  }

  it('narrows the window down to the oldest play', async () => {
    route(historyRoute(dailyPlays))

    const { getTracearrFirstPlay } = await load()

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2021-03-15T20:00:00.000Z',
      title: 'The Office',
      play: { startedAt: Date.parse('2021-03-15T20:00:00.000Z') },
    })
    expect(
      requestsTo('history').every(([input]) => {
        const url = new URL(input)

        return (
          url.searchParams.get('server_id') === 's1' &&
          url.searchParams.get('pageSize') === '100'
        )
      }),
    ).toBe(true)
    expect(
      historyRequests(true).every(
        (url) => url.searchParams.get('user_id') === 'u1',
      ),
    ).toBe(true)
  })

  it('takes one request for a user with less than a page of plays', async () => {
    route(historyRoute(dailyPlays.slice(0, 30)))

    const { getTracearrFirstPlay } = await load()

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2021-03-15T20:00:00.000Z',
    })
    expect(historyRequests(true)).toHaveLength(1)
  })

  it('never searches before the server has plays', async () => {
    route(historyRoute(dailyPlays))

    const { getTracearrFirstPlay } = await load()

    await getTracearrFirstPlay('42')

    expect(
      historyRequests(true).every((url) => {
        const until = url.searchParams.get('until')

        return !until || Date.parse(until) >= firstPlayAt - 1
      }),
    ).toBe(true)
  })

  it('finds the oldest of plays less than a day apart', async () => {
    const firstFilm = Date.parse('2021-03-31T23:30:00.000Z')
    const secondFilm = Date.parse('2021-04-01T00:30:00.000Z')

    route(
      historyRoute([firstFilm, secondFilm, ...dailyPlays.slice(17)], {
        movieTitles: { [firstFilm]: 'First film', [secondFilm]: 'Second film' },
      }),
    )

    const { getTracearrFirstPlay } = await load()

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2021-03-31T23:30:00.000Z',
      title: 'First film',
      play: { mediaType: 'movie', title: 'First film' },
    })
  })

  it('is null for a user without plays or not on the server', async () => {
    route(historyRoute([]))

    const { getTracearrFirstPlay } = await load()

    await expect(getTracearrFirstPlay('42')).resolves.toBeNull()
    expect(historyRequests(true)).toHaveLength(1)

    await expect(getTracearrFirstPlay('7')).resolves.toBeNull()
    expect(historyRequests(true)).toHaveLength(1)
  })

  it('keeps the first play for a day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    route(historyRoute(dailyPlays))

    const { getTracearrFirstPlay } = await load()

    await getTracearrFirstPlay('42')

    const requestCount = requestsTo('history').length

    vi.advanceTimersByTime(12 * 60 * 60 * 1000)
    await getTracearrFirstPlay('42')

    expect(requestsTo('history')).toHaveLength(requestCount)

    vi.advanceTimersByTime(DAY)
    await getTracearrFirstPlay('42')

    expect(requestsTo('history').length).toBeGreaterThan(requestCount)
  })

  it('does not keep a failure', async () => {
    route(historyRoute(dailyPlays, { history: () => 'not a page' }))

    const { getTracearrFirstPlay } = await load()

    await expect(getTracearrFirstPlay('42')).resolves.toBeNull()

    route(historyRoute(dailyPlays))

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      title: 'The Office',
    })
  })

  it('does not keep a result when a later page fails', async () => {
    const working = historyRoute(dailyPlays).history

    route(
      historyRoute(dailyPlays, {
        history: (url) =>
          url.searchParams.has('user_id') && url.searchParams.has('until')
            ? 'not a page'
            : working(url),
      }),
    )

    const { getTracearrFirstPlay } = await load()

    await expect(getTracearrFirstPlay('42')).resolves.toBeNull()

    route(historyRoute(dailyPlays))

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2021-03-15T20:00:00.000Z',
    })
  })

  it('stops when Tracearr returns plays after `until`', async () => {
    route(
      historyRoute([], {
        history: () => ({
          data: [record(firstPlayAt)],
          meta: { nextCursor: 'next', pageSize: 100 },
        }),
      }),
    )

    const { getTracearrFirstPlay } = await load()

    await expect(getTracearrFirstPlay('42')).resolves.toBeNull()
    expect(historyRequests(true)).toHaveLength(2)
  })

  it('deduplicates concurrent first-play lookups for the same user', async () => {
    route(historyRoute(dailyPlays))

    const { getTracearrFirstPlay } = await load()
    const [first, second] = await Promise.all([
      getTracearrFirstPlay('42'),
      getTracearrFirstPlay('42'),
    ])

    expect(first).toEqual(second)
    expect(first).toMatchObject({ date: '2021-03-15T20:00:00.000Z' })

    const singleLookupCalls = requestsTo('history').length

    delete (globalThis as { rewindarrTracearr?: unknown }).rewindarrTracearr
    vi.resetModules()
    route(historyRoute(dailyPlays))

    const fresh = await load()

    await fresh.getTracearrFirstPlay('42')
    expect(requestsTo('history').length - singleLookupCalls).toBe(
      singleLookupCalls,
    )
  })

  it('reads the first play from complete stored history without querying Tracearr', async () => {
    const completeHistory = [
      { ...record(firstPlayAt, 'Oldest Movie'), id: 'p-old', rating_key: '10' },
      { ...record(firstPlayAt + DAY, 'Newer Movie'), id: 'p-new' },
    ]

    route({
      ...historyRoute([]),
      history: () => ({
        data: completeHistory,
        meta: { nextCursor: null, pageSize: 100 },
      }),
    })

    const { getTracearrFirstPlay, getTracearrPlays } = await load('s1')

    await getTracearrPlays('2020-01-01')

    const historyCallsAfterSync = requestsTo('history').length

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2021-03-15T20:00:00.000Z',
      title: 'Oldest Movie',
      play: { id: 'p-old', ratingKey: '10' },
    })
    expect(requestsTo('history')).toHaveLength(historyCallsAfterSync)
  })

  it('reads from complete stored history when tracearrServerId is unset', async () => {
    const completeHistory = [
      { ...record(firstPlayAt, 'Oldest Movie'), id: 'p-old', rating_key: '10' },
    ]

    route({
      ...historyRoute([]),
      history: () => ({
        data: completeHistory,
        meta: { nextCursor: null, pageSize: 100 },
      }),
    })

    const { getTracearrFirstPlay, getTracearrPlays } = await load('')

    await getTracearrPlays('2020-01-01')

    const historyCallsAfterSync = requestsTo('history').length

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2021-03-15T20:00:00.000Z',
      title: 'Oldest Movie',
      play: { id: 'p-old', ratingKey: '10' },
    })
    expect(requestsTo('history')).toHaveLength(historyCallsAfterSync)
  })
})

describe('getTracearrPlays', () => {
  const DAY = 24 * 60 * 60 * 1000
  const now = Date.parse('2026-10-28T12:00:00.000Z')
  // A play every 6 hours for two years: 30 pages, 15 of them for the past year
  const playTimes = Array.from(
    { length: 4 * 730 },
    (_, i) => now - (i + 1) * 6 * 60 * 60 * 1000,
  )
  const yearAgo = new Date(now - 365 * DAY)

  function record(startedAt: number) {
    return {
      id: String(startedAt),
      server_id: 's1',
      started_at: new Date(startedAt).toISOString(),
      media_type: 'movie',
      media_title: 'Dune',
      show_title: null,
      artist_name: null,
      duration_ms: 60_000,
      percent_complete: 80,
      total_duration_ms: 75_000,
      poster_url: null,
      user: { id: 'u1', avatar_url: null },
    }
  }

  // Like Tracearr, the plays up to `until` newest first, with the offset as the
  // cursor
  function historyRoute(
    getPlayTimes: () => number[],
    isFailing: (url: URL) => boolean = () => false,
  ): Handlers {
    return {
      servers: () => ({ data: [plexServer('s1')] }),
      history: (url) => {
        if (isFailing(url)) {
          return 'not a page'
        }

        const until = url.searchParams.get('until')
        const times = getPlayTimes()
          .filter((time) => !until || time <= Date.parse(until))
          .sort((a, b) => b - a)
        const offset = Number(url.searchParams.get('cursor') ?? 0)
        const pageSize = Number(url.searchParams.get('pageSize'))
        const end = offset + pageSize

        return {
          data: times.slice(offset, end).map(record),
          meta: {
            nextCursor: end < times.length ? String(end) : null,
            pageSize,
          },
        }
      },
    }
  }

  // The shared store's functions for Tracearr's history, as the pages use them
  async function loadHistory() {
    const tracearr = await load()
    const history = await import('./playHistory')
    const readers = () => tracearr.getTracearrHistoryReaders()

    return {
      ...tracearr,
      getTracearrReadProgress: (since: string | Date, timeout?: number) =>
        history.getReadProgress(readers(), new Date(since).getTime(), timeout),
      getTracearrHistoryStatus: () => history.getReadStatus(readers()),
      startTracearrHistoryRead: () => history.startReading(readers()),
      rereadTracearrHistory: () => history.readAgain(readers()),
    }
  }

  function historyCursors() {
    return requestsTo('history').map(([input]) =>
      new URL(input).searchParams.get('cursor'),
    )
  }

  function startTimes(plays: { startedAt: number }[]) {
    return plays.map((play) => play.startedAt)
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
  })

  it('answers a window once the read gets back to it, and reads on to the oldest play', async () => {
    route(historyRoute(() => playTimes))

    const { getTracearrPlays } = await load()
    const yearPlays = await getTracearrPlays(yearAgo)

    expect(yearPlays).toHaveLength(1460)
    expect(yearPlays[0].percentComplete).toBe(80)
    expect(yearPlays[0].lengthMs).toBe(75_000)
    expect(yearPlays.every((play) => play.startedAt >= yearAgo.getTime())).toBe(
      true,
    )

    await vi.waitFor(() => {
      expect(requestsTo('history')).toHaveLength(30)
    })
    await expect(getTracearrPlays('2010-01-01')).resolves.toHaveLength(2920)

    // Every page was read once
    expect(historyCursors()).toHaveLength(30)
    expect(new Set(historyCursors()).size).toBe(30)
    expect(
      requestsTo('history').every(([input]) => {
        const url = new URL(input)

        return (
          url.searchParams.get('server_id') === 's1' &&
          !url.searchParams.has('since')
        )
      }),
    ).toBe(true)
  })

  it('answers a shorter window while a longer read goes on', async () => {
    const handlers = historyRoute(() => playTimes)
    const gate = Promise.withResolvers<void>()

    // Holds back the pages after the first five
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input)

      if (Number(url.searchParams.get('cursor')) >= 500) {
        await gate.promise
      }

      return Response.json(
        handlers[url.pathname.replace('/api/v2/public/', '')](url),
      )
    })

    const { getTracearrPlays } = await load()
    const allTime = getTracearrPlays('2010-01-01')

    let isAllTimeRead = false

    void allTime.then(() => {
      isAllTimeRead = true
    })

    await expect(
      getTracearrPlays(new Date(now - 7 * DAY)),
    ).resolves.toHaveLength(28)
    expect(isAllTimeRead).toBe(false)

    gate.resolve()

    await expect(allTime).resolves.toHaveLength(2920)
  })

  it('keeps what it read when a page fails, and goes on from there', async () => {
    let failures = 1

    route(
      historyRoute(
        () => playTimes,
        (url) => url.searchParams.get('cursor') === '1000' && failures-- > 0,
      ),
    )

    const { getTracearrPlays } = await load()

    await expect(getTracearrPlays('2010-01-01')).resolves.toEqual([])
    await expect(getTracearrPlays('2010-01-01')).resolves.toHaveLength(2920)

    const cursors = historyCursors()

    expect(cursors.filter((cursor) => cursor === null)).toHaveLength(1)
    expect(cursors.filter((cursor) => cursor === '1000')).toHaveLength(2)
  })

  it('reads only the newest plays again after a while', async () => {
    let times = playTimes

    route(historyRoute(() => times))

    const { getTracearrPlays } = await load()

    await getTracearrPlays('2010-01-01')

    const newPlay = now + 5 * 60 * 1000
    const [deletedPlay] = playTimes
    const oldDeletedPlay = playTimes[2000]

    times = [
      newPlay,
      ...playTimes.filter(
        (time) => time !== deletedPlay && time !== oldDeletedPlay,
      ),
    ]
    vi.setSystemTime(now + 4 * 60 * 1000)
    await getTracearrPlays('2010-01-01')

    expect(requestsTo('history')).toHaveLength(30)

    vi.setSystemTime(now + 10 * 60 * 1000)

    const plays = startTimes(await getTracearrPlays('2010-01-01'))

    // One page goes back past two days before the last read
    expect(requestsTo('history')).toHaveLength(31)
    expect(plays).toContain(newPlay)
    expect(plays).not.toContain(deletedPlay)
    // Only reading the whole history again drops an older deleted play
    expect(plays).toContain(oldDeletedPlay)
    expect(plays).toHaveLength(2920)
  })

  it('reads the whole history again in the background after a week', async () => {
    let times = playTimes

    route(historyRoute(() => times))

    const { getTracearrPlays } = await load()

    await getTracearrPlays('2010-01-01')

    const deletedPlay = playTimes[2000]

    times = playTimes.filter((time) => time !== deletedPlay)
    vi.setSystemTime(now + 8 * DAY)

    // The current plays answer while the history is read again
    expect(startTimes(await getTracearrPlays('2010-01-01'))).toContain(
      deletedPlay,
    )

    await vi.waitFor(async () => {
      expect(startTimes(await getTracearrPlays('2010-01-01'))).not.toContain(
        deletedPlay,
      )
    })
    expect(requestsTo('history')).toHaveLength(30 + 1 + 30)
  })

  it('leaves part of the rate limit for other requests', async () => {
    const LIMIT = 10
    const WINDOW = 60 * 1000
    const handlers = historyRoute(() => playTimes.slice(0, 1500))
    const requestCounts: number[] = []

    let windowStart = -Infinity
    let rateLimited = 0

    // Responses are still read on the real event loop
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(now)

    // Like Tracearr, a fixed window that starts with its first request
    fetchMock.mockImplementation(async (input: string) => {
      const time = Date.now()

      if (time >= windowStart + WINDOW) {
        windowStart = time
        requestCounts.push(0)
      }

      const count = ++requestCounts[requestCounts.length - 1]
      const headers = {
        'x-ratelimit-limit': String(LIMIT),
        'x-ratelimit-remaining': String(Math.max(0, LIMIT - count)),
        'x-ratelimit-reset': String(
          Math.ceil((windowStart + WINDOW - time) / 1000),
        ),
      }

      if (count > LIMIT) {
        rateLimited++

        return new Response('Too many requests', { status: 429, headers })
      }

      const url = new URL(input)
      const handler = handlers[url.pathname.replace('/api/v2/public/', '')]

      return Response.json(handler(url), { headers })
    })

    const { getTracearrPlays } = await load()
    const plays = getTracearrPlays(yearAgo)

    await vi.advanceTimersByTimeAsync(10 * WINDOW)

    await expect(plays).resolves.toHaveLength(1460)
    expect(rateLimited).toBe(0)
    // The servers request and 15 pages of history, at most 8 a minute
    expect(requestCounts.reduce((sum, count) => sum + count)).toBe(16)
    expect(Math.max(...requestCounts)).toBe(8)
  })

  it('shares its plays with another copy of the module', async () => {
    route(historyRoute(() => playTimes.slice(0, 50)))

    const first = await load()

    await first.getTracearrPlays('2010-01-01')
    vi.resetModules()

    const second = await load()

    await expect(second.getTracearrPlays('2010-01-01')).resolves.toHaveLength(
      50,
    )
    expect(requestsTo('history')).toHaveLength(1)
    expect(requestsTo('servers')).toHaveLength(1)
  })

  describe('reading in the background', () => {
    it('shows how far the read is while a period is still being read', async () => {
      const handlers = historyRoute(() => playTimes)
      const gate = Promise.withResolvers<void>()

      // Holds back the pages after the first five
      fetchMock.mockImplementation(async (input: string) => {
        const url = new URL(input)

        if (Number(url.searchParams.get('cursor')) >= 500) {
          await gate.promise
        }

        return Response.json(
          handlers[url.pathname.replace('/api/v2/public/', '')](url),
        )
      })

      const { getTracearrPlays, getTracearrReadProgress } = await loadHistory()
      const progress = await getTracearrReadProgress('2010-01-01', 200)

      expect(progress).toMatchObject({
        playCount: 500,
        oldestPlayAt: playTimes[499],
        isComplete: false,
        isReading: true,
        hasFailed: false,
        reread: null,
        hasSaveFailed: false,
      })
      // By time, from now back to the server's first play
      expect(progress?.progress).toBeCloseTo(500 / 2920, 2)
      // A period the read has already passed can be shown
      await expect(
        getTracearrReadProgress(new Date(now - 7 * DAY), 200),
      ).resolves.toBeNull()

      gate.resolve()

      await expect(getTracearrPlays('2010-01-01')).resolves.toHaveLength(2920)
      await expect(
        getTracearrReadProgress('2010-01-01', 200),
      ).resolves.toBeNull()
    })

    it('lets the page through when the read stops', async () => {
      route(
        historyRoute(
          () => playTimes,
          () => true,
        ),
      )

      const { getTracearrReadProgress } = await loadHistory()

      await expect(
        getTracearrReadProgress('2010-01-01', 200),
      ).resolves.toBeNull()
    })

    it('reads the whole history without a page asking for it', async () => {
      route(historyRoute(() => playTimes))

      const { getTracearrHistoryStatus, startTracearrHistoryRead } =
        await loadHistory()

      startTracearrHistoryRead()

      await vi.waitFor(async () => {
        expect(await getTracearrHistoryStatus()).toMatchObject({
          playCount: 2920,
          oldestPlayAt: playTimes[2919],
          progress: 1,
          isComplete: true,
          isReading: false,
        })
      })

      // Every page was read once. The search for the first play has no cursor.
      const pageCursors = historyCursors().filter(Boolean)

      expect(pageCursors).toHaveLength(29)
      expect(new Set(pageCursors).size).toBe(29)
    })

    it('reads the whole history again when asked', async () => {
      let times = playTimes

      route(historyRoute(() => times))

      const {
        getTracearrHistoryStatus,
        getTracearrPlays,
        rereadTracearrHistory,
      } = await loadHistory()

      await getTracearrPlays('2010-01-01')

      const deletedPlay = playTimes[2000]

      times = playTimes.filter((time) => time !== deletedPlay)

      await rereadTracearrHistory()

      // The current plays answer until the new read is done
      expect((await getTracearrHistoryStatus()).reread).not.toBeNull()

      await vi.waitFor(async () => {
        expect(await getTracearrHistoryStatus()).toMatchObject({
          playCount: 2919,
          reread: null,
        })
      })
      expect(startTimes(await getTracearrPlays('2010-01-01'))).not.toContain(
        deletedPlay,
      )
    })

    it('goes on with a read that stopped when asked to read again', async () => {
      let failures = 1

      route(
        historyRoute(
          () => playTimes,
          (url) => url.searchParams.get('cursor') === '1000' && failures-- > 0,
        ),
      )

      const {
        getTracearrHistoryStatus,
        rereadTracearrHistory,
        startTracearrHistoryRead,
      } = await loadHistory()

      startTracearrHistoryRead()

      await vi.waitFor(async () => {
        expect(await getTracearrHistoryStatus()).toMatchObject({
          playCount: 1000,
          isReading: false,
          hasFailed: true,
        })
      })

      await rereadTracearrHistory()
      await vi.waitFor(async () => {
        expect(await getTracearrHistoryStatus()).toMatchObject({
          isComplete: true,
          hasFailed: false,
        })
      })
      expect(
        historyCursors().filter((cursor) => cursor === '100'),
      ).toHaveLength(1)
    })

    it('tries again a minute after a page fails', async () => {
      let failures = 1

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.setSystemTime(now)
      route(
        historyRoute(
          () => playTimes,
          (url) => url.searchParams.get('cursor') === '1000' && failures-- > 0,
        ),
      )

      const { getTracearrHistoryStatus, startTracearrHistoryRead } =
        await loadHistory()

      startTracearrHistoryRead()

      await vi.waitFor(async () => {
        expect(await getTracearrHistoryStatus()).toMatchObject({
          playCount: 1000,
          hasFailed: true,
        })
      })
      await vi.advanceTimersByTimeAsync(30 * 1000)

      expect(await getTracearrHistoryStatus()).toMatchObject({
        playCount: 1000,
        isReading: false,
      })

      await vi.advanceTimersByTimeAsync(30 * 1000)
      await vi.waitFor(async () => {
        expect(await getTracearrHistoryStatus()).toMatchObject({
          playCount: 2920,
          isComplete: true,
          hasFailed: false,
        })
      })
    })
  })

  describe('saved history', () => {
    const HISTORY_KEY = 'tracearr|http://tracearr:3000|'

    function savedPlay(startedAt: number): Play {
      return {
        id: String(startedAt),
        startedAt,
        mediaType: 'movie',
        durationMs: 60_000,
        percentComplete: null,
        title: 'Dune',
        showTitle: null,
        artistName: null,
        year: null,
        thumb: '',
        ratingKey: null,
        grandparentRatingKey: null,
        mediaId: null,
        showMediaId: null,
        imdbId: null,
        tmdbId: null,
        identityId: 'u1',
        avatar: '',
        seasonNumber: null,
        episodeNumber: null,
        transcodeDecision: null,
        lengthMs: null,
      }
    }

    async function loadWithSnapshot(snapshot: PlaysSnapshot | null = null) {
      const tracearr = await load()
      const historyFile = await import('./playHistoryFile')

      vi.mocked(historyFile.readHistoryFile).mockResolvedValue(
        new Map(snapshot ? [[HISTORY_KEY, snapshot]] : []),
      )

      return { ...tracearr, ...historyFile }
    }

    function savedHistory(overrides: Partial<PlaysSnapshot> = {}) {
      return {
        plays: playTimes.map(savedPlay),
        readTo: -Infinity,
        toppedUpAt: now,
        rebuildAt: now + 7 * DAY,
        ...overrides,
      }
    }

    it('starts from the history saved before a restart', async () => {
      route(historyRoute(() => playTimes))

      const { getTracearrPlays, readHistoryFile } =
        await loadWithSnapshot(savedHistory())
      const [allTime, year] = await Promise.all([
        getTracearrPlays('2010-01-01'),
        getTracearrPlays(yearAgo),
      ])

      expect(allTime).toHaveLength(2920)
      expect(year).toHaveLength(1460)
      expect(requestsTo('history')).toHaveLength(0)
      expect(readHistoryFile).toHaveBeenCalledTimes(1)
    })

    it('catches up on plays since the history was saved', async () => {
      const newPlay = now - 60 * 60 * 1000

      route(historyRoute(() => [newPlay, ...playTimes]))

      const { getTracearrPlays } = await loadWithSnapshot(
        savedHistory({ toppedUpAt: now - 3 * DAY }),
      )
      const plays = startTimes(await getTracearrPlays('2010-01-01'))

      // One page goes back past two days before the save
      expect(requestsTo('history')).toHaveLength(1)
      expect(plays).toContain(newPlay)
      expect(plays).toHaveLength(2921)
    })

    it('goes on reading from where the saved history stopped', async () => {
      route(historyRoute(() => playTimes))

      const { getTracearrPlays } = await loadWithSnapshot(
        savedHistory({
          plays: playTimes.slice(0, 1000).map(savedPlay),
          readTo: playTimes[999],
          cursor: '1000',
        }),
      )

      await expect(getTracearrPlays('2010-01-01')).resolves.toHaveLength(2920)
      expect(historyCursors()[0]).toBe('1000')
      expect(historyCursors()).toHaveLength(20)
    })

    it('saves the history a minute after it changes', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.setSystemTime(now)
      route(historyRoute(() => playTimes))

      const { getTracearrPlays, writeHistoryFile } = await loadWithSnapshot()

      await getTracearrPlays('2010-01-01')

      // Each of the 30 pages changed the history
      expect(writeHistoryFile).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(60 * 1000)

      expect(writeHistoryFile).toHaveBeenCalledTimes(1)

      const [[key, saved]] = vi.mocked(writeHistoryFile).mock.calls[0][0]

      // Without the API key
      expect(key).toBe(HISTORY_KEY)
      expect(saved.plays).toHaveLength(2920)
      expect(saved).toMatchObject({ readTo: -Infinity, toppedUpAt: now })
    })

    it('goes on without saving when the history cannot be written', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.setSystemTime(now)
      route(historyRoute(() => playTimes))

      const { getTracearrPlays, writeHistoryFile } = await loadWithSnapshot()

      vi.mocked(writeHistoryFile).mockRejectedValue(new Error('EROFS'))

      await getTracearrPlays('2010-01-01')
      await vi.advanceTimersByTimeAsync(60 * 1000)

      // A top-up tries again, without logging the same problem twice
      vi.setSystemTime(now + 10 * 60 * 1000)

      await expect(getTracearrPlays('2010-01-01')).resolves.toHaveLength(2920)
      await vi.advanceTimersByTimeAsync(60 * 1000)

      expect(writeHistoryFile).toHaveBeenCalledTimes(2)
      expect(console.error).toHaveBeenCalledTimes(1)
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Unable to save the play history'),
        expect.any(Error),
      )
    })
  })
})

describe('other servers', () => {
  // s1 is the chosen Plex server, s2 a Jellyfin server whose plays count too,
  // and s3 a Plex server whose plays don't
  const servers = [plexServer('s1'), jellyfinServer('s2'), plexServer('s3')]
  const records = [
    record('p1', 's1', '2026-10-03T00:00:00.000Z'),
    record('p2', 's2', '2026-10-02T00:00:00.000Z'),
    record('p3', 's3', '2026-10-01T00:00:00.000Z'),
  ]

  function record(id: string, serverId: string, startedAt: string) {
    return {
      id,
      server_id: serverId,
      started_at: startedAt,
      media_type: 'movie',
      media_title: 'Dune',
      show_title: null,
      artist_name: null,
      duration_ms: 60_000,
      percent_complete: 100,
      poster_url: null,
      rating_key: `key-${serverId}`,
      grandparent_rating_key: null,
      media_id: 'm1',
      user: { id: 'u1', avatar_url: null },
    }
  }

  // Like Tracearr, the plays up to `until` of the server asked for, or of
  // every server
  function historyRoute(): Handlers {
    return {
      servers: () => ({ data: servers }),
      users: () => ({
        data: [user('s1')],
        meta: { nextCursor: null, pageSize: 100 },
      }),
      history: (url) => {
        const serverId = url.searchParams.get('server_id')
        const until = url.searchParams.get('until')

        return {
          data: records.filter(
            (record) =>
              (!serverId || record.server_id === serverId) &&
              (!until || Date.parse(record.started_at) <= Date.parse(until)),
          ),
          meta: { nextCursor: null, pageSize: 100 },
        }
      },
    }
  }

  function historyServerIds() {
    return requestsTo('history').map(([input]) =>
      new URL(input).searchParams.get('server_id'),
    )
  }

  it('counts the plays of the chosen servers, reading each on its own', async () => {
    route(historyRoute())

    const { getTracearrPlays } = await load('s1', ['s2'])
    const plays = await getTracearrPlays('2026-01-01')

    expect(plays.map((play) => play.id).sort()).toEqual(['p1', 'p2'])
    expect(new Set(historyServerIds())).toEqual(new Set(['s1', 's2']))
  })

  it("keeps only the chosen server's rating keys", async () => {
    route(historyRoute())

    const { getTracearrPlays } = await load('s1', ['s2'])
    const plays = await getTracearrPlays('2026-01-01')

    expect(plays.find((play) => play.id === 'p1')).toMatchObject({
      ratingKey: 'key-s1',
    })
    expect(plays.find((play) => play.id === 'p2')).toMatchObject({
      ratingKey: null,
      grandparentRatingKey: null,
    })
  })

  it("reads only the added server's plays when one is added", async () => {
    route(historyRoute())

    const { default: getSettings } = await import('./getSettings')
    const { getTracearrPlays } = await load('s1')

    await getTracearrPlays('2026-01-01')

    const chosenServerReads = historyServerIds().length

    vi.mocked(getSettings).mockReturnValue(setup('s1', ['s2']))

    await expect(getTracearrPlays('2026-01-01')).resolves.toHaveLength(2)
    expect(historyServerIds().slice(chosenServerReads)).toEqual(['s2'])
  })

  it('leaves out a saved server that is the chosen one', async () => {
    route(historyRoute())

    const { getTracearrHistoryReaders } = await load('s1', ['s1', 's2', 's2'])

    expect(getTracearrHistoryReaders().map((reader) => reader.key)).toEqual([
      'tracearr|http://tracearr:3000|s1',
      'tracearr|http://tracearr:3000|s2',
    ])
  })

  it('finds the first play on any of the chosen servers', async () => {
    route(historyRoute())

    const { getTracearrFirstPlay } = await load('s1', ['s2'])

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2026-10-02T00:00:00.000Z',
      play: { id: 'p2', ratingKey: null },
    })
    expect(historyServerIds()).not.toContain('s3')
  })

  it('reads the earliest play on another server from complete stored history without rating keys', async () => {
    route(historyRoute())

    const { getTracearrFirstPlay, getTracearrPlays } = await load('s1', ['s2'])

    await getTracearrPlays('2026-01-01')

    const historyCallsAfterSync = requestsTo('history').length

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2026-10-02T00:00:00.000Z',
      play: { id: 'p2', ratingKey: null },
    })
    expect(requestsTo('history')).toHaveLength(historyCallsAfterSync)
  })

  it('falls back to querying Tracearr when another counted server history is incomplete', async () => {
    route(historyRoute())

    const { default: getSettings } = await import('./getSettings')
    const { getTracearrFirstPlay, getTracearrPlays } = await load('s1')

    await getTracearrPlays('2026-01-01')

    const historyCallsAfterSync = requestsTo('history').length

    vi.mocked(getSettings).mockReturnValue(setup('s1', ['s2']))

    await expect(getTracearrFirstPlay('42')).resolves.toMatchObject({
      date: '2026-10-02T00:00:00.000Z',
      play: { id: 'p2', ratingKey: null },
    })
    expect(requestsTo('history').length).toBeGreaterThan(historyCallsAfterSync)
  })

  it('is not removed while another chosen server still has it, and opens on the chosen one only', async () => {
    route({
      servers: () => ({ data: servers }),
      'media/m1': () => ({
        id: 'm1',
        availability: [
          { server_id: 's1', rating_key: '10', removed_at: '2026-01-01' },
          { server_id: 's2', rating_key: 'abc', removed_at: null },
        ],
      }),
    })

    const { getTracearrMedia } = await load('s1', ['s2'])
    const media = await getTracearrMedia('m1')

    expect(media.isDeleted).toBe(false)
    expect(media.ratingKey).toBeUndefined()
  })

  it('is removed when only a server whose plays do not count has it', async () => {
    route({
      servers: () => ({ data: servers }),
      'media/m1': () => ({
        id: 'm1',
        availability: [
          { server_id: 's1', rating_key: '10', removed_at: '2026-01-01' },
          { server_id: 's3', rating_key: '20', removed_at: null },
        ],
      }),
    })

    const { getTracearrMedia } = await load('s1', ['s2'])

    await expect(getTracearrMedia('m1')).resolves.toMatchObject({
      isDeleted: true,
    })
  })

  it("shows the chosen servers' streams, with only the chosen one's rating keys", async () => {
    const stream = (serverId: string) => ({
      id: `stream-${serverId}`,
      server_id: serverId,
      username: 'Jane',
      media_type: 'movie',
      media_title: 'Dune',
      rating_key: '10',
      parent_rating_key: null,
      grandparent_rating_key: null,
      poster_url: null,
      progress_ms: 0,
      duration_ms: null,
      state: 'playing',
    })

    route({
      servers: () => ({ data: servers }),
      users: () => ({
        data: [user('s1')],
        meta: { nextCursor: null, pageSize: 100 },
      }),
      streams: () => ({ data: ['s1', 's2', 's3'].map(stream) }),
    })

    const { getTracearrActivity } = await load('s1', ['s2'])
    const activity = await getTracearrActivity()

    expect(
      activity?.sessions.map(({ session_key, rating_key }) => ({
        session_key,
        rating_key,
      })),
    ).toEqual([
      { session_key: 'stream-s1', rating_key: 10 },
      { session_key: 'stream-s2', rating_key: 0 },
    ])
    expect(
      new URL(requestsTo('streams')[0][0]).searchParams.has('server_id'),
    ).toBe(false)
  })

  describe("another server's streams", () => {
    const stream = {
      id: 'stream-s2',
      server_id: 's2',
      username: 'Jane',
      media_type: 'movie',
      media_title: 'Dune',
      media_id: 'm1',
      rating_key: 'abc',
      parent_rating_key: null,
      grandparent_rating_key: null,
      poster_url: null,
      progress_ms: 0,
      duration_ms: null,
      state: 'playing',
    }
    const s2Account = {
      server_id: 's2',
      username: 'jane',
      external_user_id: 'abc',
      removed_at: null,
    }

    function streamsRoute(users: unknown[]): Handlers {
      return {
        servers: () => ({ data: servers }),
        users: () => ({
          data: users,
          meta: { nextCursor: null, pageSize: 100 },
        }),
        streams: () => ({ data: [stream] }),
        'media/m1': () => ({
          id: 'm1',
          availability: [
            { server_id: 's1', rating_key: '10', removed_at: null },
            { server_id: 's2', rating_key: 'abc', removed_at: null },
          ],
        }),
      }
    }

    it("are the user's when their accounts are linked in Tracearr", async () => {
      const linked = user('s1')

      linked.accounts.push(s2Account)
      route(streamsRoute([linked]))

      const { getTracearrActivity } = await load('s1', ['s2'])

      await expect(getTracearrActivity()).resolves.toMatchObject({
        sessions: [{ user_id: 42 }],
      })
    })

    it("are not a user's when someone else there has their name", async () => {
      route(
        streamsRoute([
          user('s1'),
          {
            id: 'u2',
            username: 'Jane',
            identity_name: null,
            email: null,
            plex_account_id: null,
            accounts: [s2Account],
          },
        ]),
      )

      const { getTracearrActivity } = await load('s1', ['s2'])

      await expect(getTracearrActivity()).resolves.toMatchObject({
        sessions: [{ user_id: 0 }],
      })
    })

    it('open the item on the chosen server', async () => {
      route(streamsRoute([user('s1')]))

      const { getTracearrActivity } = await load('s1', ['s2'])

      await expect(getTracearrActivity()).resolves.toMatchObject({
        sessions: [{ rating_key: 10 }],
      })
    })
  })

  it('stops counting the plays of a server that is gone from Tracearr', async () => {
    const routes = historyRoute()

    route(routes)

    const { getTracearrPlays } = await load('s1', ['s2'])

    await getTracearrPlays('2026-01-01')

    // Tracearr's servers are cached for 5 minutes
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 10 * 60 * 1000)
    route({ ...routes, servers: () => ({ data: [plexServer('s1')] }) })

    const plays = await getTracearrPlays('2026-01-01')

    expect(plays.map((play) => play.id)).toEqual(['p1'])
  })

  it('offers the other servers of either type, but not Emby', async () => {
    const { selectOtherServers } = await load()
    const embyServer = { ...plexServer('s4'), server_type: 'emby' }
    const all = [...servers, embyServer] as Parameters<
      typeof selectOtherServers
    >[0]

    expect(
      selectOtherServers(all, all[0], ['s1', 's2', 's4', 'gone']).map(
        (server) => server.server_id,
      ),
    ).toEqual(['s2'])
  })
})

describe('getTranscodeDecision', () => {
  it('puts the stream in Plex words, as Tautulli does', async () => {
    const { getTranscodeDecision } = await load()

    expect(
      getTranscodeDecision({ is_transcode: true, video_decision: 'copy' }),
    ).toBe('transcode')
    expect(
      getTranscodeDecision({
        is_transcode: false,
        video_decision: 'copy',
        audio_decision: 'directplay',
      }),
    ).toBe('copy')
    expect(
      getTranscodeDecision({
        is_transcode: false,
        video_decision: 'directplay',
      }),
    ).toBe('direct play')
  })

  it('goes by the tracks when the stream has no decision', async () => {
    const { getTranscodeDecision } = await load()

    expect(
      getTranscodeDecision({
        is_transcode: null,
        video_decision: 'copy',
        audio_decision: 'transcode',
      }),
    ).toBe('transcode')
    expect(getTranscodeDecision({ video_decision: 'transcode' })).toBe(
      'transcode',
    )
  })

  it('has none when Tracearr has none', async () => {
    const { getTranscodeDecision } = await load()

    expect(getTranscodeDecision({})).toBeNull()
    expect(
      getTranscodeDecision({
        is_transcode: null,
        video_decision: null,
        audio_decision: null,
      }),
    ).toBeNull()
  })
})

describe('getPosterUrl', () => {
  const BASE = 'http://tracearr:3000'
  const ALBUM_POSTER =
    '/api/v1/images/proxy?server=s1&url=%2Flibrary%2Fmetadata%2F35934%2Fthumb%2F1769736234&width=360&height=540&fallback=poster&v=79763dc3'

  it("asks for a Plex track's artist instead of its album", async () => {
    const { getPosterUrl } = await load()
    const url = new URL(
      getPosterUrl(
        {
          media_type: 'track',
          poster_url: ALBUM_POSTER,
          grandparent_rating_key: '32148',
        },
        BASE,
      ),
    )

    expect(url.origin).toBe(BASE)
    expect(url.searchParams.get('url')).toBe(
      '/library/metadata/32148/thumb/1769736234',
    )
    expect(url.searchParams.get('width')).toBe('360')
    expect(url.searchParams.has('v')).toBe(false)
  })

  it('leaves other media and posters it cannot read alone', async () => {
    const { getPosterUrl } = await load()

    expect(
      getPosterUrl(
        {
          media_type: 'episode',
          poster_url: ALBUM_POSTER,
          grandparent_rating_key: '32148',
        },
        BASE,
      ),
    ).toBe(`${BASE}${ALBUM_POSTER}`)
    expect(
      getPosterUrl(
        {
          media_type: 'track',
          poster_url: '/api/v1/images/proxy?server=s1&url=abc123',
          grandparent_rating_key: 'f00d',
        },
        BASE,
      ),
    ).toBe(`${BASE}/api/v1/images/proxy?server=s1&url=abc123`)
    expect(
      getPosterUrl(
        { media_type: 'track', poster_url: null, grandparent_rating_key: '1' },
        BASE,
      ),
    ).toBe('')
  })
})

describe('server switch isolation and play validation', () => {
  it('ignores in-flight cached results from another Tracearr server or URL', async () => {
    let resolveFirst!: (value: Response) => void
    let callCount = 0

    fetchMock.mockImplementation(async (input: string) => {
      callCount++

      const url = new URL(input)

      if (url.hostname === 'first-tracearr') {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve
        })
      }

      return Response.json({ data: [plexServer('s2')] })
    })

    const { default: getSettings } = await import('./getSettings')

    vi.mocked(getSettings).mockImplementation(() => {
      const settings = setup('s1')

      settings.connection.tracearrUrl =
        callCount === 0
          ? 'http://first-tracearr:3000'
          : 'http://second-tracearr:3000'

      return settings
    })

    const { getTracearrServers } = await import('./fetchTracearr')
    const firstPromise = getTracearrServers()
    const secondPromise = getTracearrServers()
    const secondServers = await secondPromise

    resolveFirst(Response.json({ data: [plexServer('s1')] }))

    const firstServers = await firstPromise

    expect(secondServers.map((server) => server.server_id)).toEqual(['s2'])
    expect(firstServers.map((server) => server.server_id)).toEqual(['s1'])
    // Calling again for the second server still uses its own fresh cache
    await expect(getTracearrServers()).resolves.toEqual(secondServers)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('drops Tracearr history records with non-finite, null or epoch started_at timestamps', async () => {
    const badRecord = (id: string, startedAt: string | null) => ({
      id,
      server_id: 's1',
      server_type: 'plex',
      media_type: 'movie',
      media_title: id,
      show_title: null,
      season_number: null,
      episode_number: null,
      year: 2020,
      artist_name: null,
      album_name: null,
      poster_url: null,
      media_id: `m-${id}`,
      show_media_id: null,
      imdb_id: null,
      tmdb_id: null,
      rating_key: '1',
      parent_rating_key: null,
      grandparent_rating_key: null,
      duration_ms: 1000,
      percent_complete: 100,
      started_at: startedAt,
      is_transcode: false,
      video_decision: 'directplay',
      audio_decision: 'directplay',
      user: {
        id: 'u1',
        server_user_id: '42',
        username: 'jane',
        thumb_url: null,
        avatar_url: null,
      },
    })

    route({
      servers: () => ({ data: [plexServer('s1')] }),
      history: () => ({
        data: [
          badRecord('bad-text', 'not-a-timestamp'),
          badRecord('bad-null', null),
          badRecord('bad-empty', ''),
          badRecord('bad-epoch', '1970-01-01T00:00:00Z'),
          {
            ...badRecord('good', '2026-06-01T12:00:00Z'),
            duration_ms: -5,
            percent_complete: Number.NaN,
          },
        ],
        meta: { nextCursor: null, pageSize: 100 },
      }),
    })

    const { getTracearrPlays } = await load('s1')
    const plays = await getTracearrPlays('2026-01-01')

    expect(plays).toHaveLength(1)
    expect(plays[0]).toMatchObject({
      id: 'good',
      startedAt: Date.parse('2026-06-01T12:00:00Z'),
      durationMs: 0,
      percentComplete: null,
    })
  })
})
