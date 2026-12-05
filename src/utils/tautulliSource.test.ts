import { Play } from '@/types/playHistory'
import { Settings } from '@/types/settings'
import { ItemRow, Library } from '@/types/statsSource'
import { cloneDeep } from 'lodash'
import { getServerSession } from 'next-auth'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import fetchTautulli from './fetchTautulli'
import getSettings from './getSettings'
import { getSnapshot, saveSnapshot } from './sourceSnapshot'
import { getTautulliPlays } from './tautulliHistory'
import tautulliSource, { getTautulliMediaData } from './tautulliSource'

vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('./fetchTautulli', () => ({ default: vi.fn() }))
vi.mock('./getSettings', () => ({ default: vi.fn() }))
vi.mock('./sourceSnapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sourceSnapshot')>()),
  getSnapshot: vi.fn(),
  saveSnapshot: vi.fn(),
}))
// The first play is made into a play the real way
vi.mock('./tautulliHistory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tautulliHistory')>()),
  getTautulliPlays: vi.fn(),
  getTautulliHistoryReaders: vi.fn(() => []),
}))
// The item lookups have tests of their own
vi.mock('./getMediaAdditionalData', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./getMediaAdditionalData')>()),
  default: vi.fn(async (items: unknown) => items),
}))

const fetchMock = vi.mocked(fetchTautulli)

function library(id: string, type: Library['section_type']) {
  return {
    section_id: id,
    section_name: id,
    section_type: type,
    count: '1',
    parent_count: '0',
    child_count: '0',
    is_active: 1,
  }
}

function tautulliData(data: unknown) {
  return { response: { result: 'success', data } } as never
}

beforeEach(() => {
  const settings: Settings = cloneDeep(DEFAULT_SETTINGS)

  settings.general.excludedUsers = ['3']
  vi.resetAllMocks()
  vi.mocked(getSettings).mockReturnValue(settings)

  const { rewindarrDownServices } = globalThis as {
    rewindarrDownServices?: Map<string, unknown>
  }

  // A host marked down by another test would otherwise fail reachability checks
  rewindarrDownServices?.clear()
  // The libraries are kept on globalThis, which would leak between tests
  delete (globalThis as { rewindarrTautulliLibraries?: unknown })
    .rewindarrTautulliLibraries
})

describe('getTautulliMediaData', () => {
  const item = { rating_key: 10 } as ItemRow

  it('reads the poster from the cached metadata', async () => {
    fetchMock.mockResolvedValue(tautulliData({ thumb: '/plex/thumb' }))

    await expect(getTautulliMediaData(item, 'movie')).resolves.toEqual({
      thumb: '/plex/thumb',
      isDeleted: false,
      ids: { imdb: null, tmdb: null, tvdb: null },
      year: null,
      credits: { directors: [], actors: [] },
      genres: [],
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'get_metadata',
      { rating_key: 10 },
      true,
      { missingMessage: expect.any(RegExp) },
    )
  })

  it("reads the item's IDs and year from the metadata", async () => {
    fetchMock.mockResolvedValue(
      tautulliData({
        year: '2017',
        guids: ['imdb://tt5753856', 'tmdb://70523', 'tvdb://334824'],
      }),
    )

    const data = await getTautulliMediaData(item, 'movie')

    expect(data.ids).toEqual({ imdb: 'tt5753856', tmdb: 70523, tvdb: 334824 })
    expect(data.year).toBe(2017)
  })

  it("reads the movie's directors and actors from the metadata", async () => {
    fetchMock.mockResolvedValue(
      tautulliData({
        directors: ['Christopher Nolan'],
        actors: ['Christian Bale', 'Heath Ledger'],
      }),
    )

    const data = await getTautulliMediaData(item, 'movie')

    expect(data.credits).toEqual({
      directors: ['Christopher Nolan'],
      actors: ['Christian Bale', 'Heath Ledger'],
    })
  })

  it("reads the item's genres from the metadata", async () => {
    fetchMock.mockResolvedValue(tautulliData({ genres: ['Action', 'Crime'] }))

    const data = await getTautulliMediaData(item, 'movie')

    expect(data.genres).toEqual(['Action', 'Crime'])
  })

  it('marks an item Tautulli no longer has as deleted', async () => {
    fetchMock.mockResolvedValue(tautulliData({}))

    const data = await getTautulliMediaData(item, 'movie')

    expect(data.isDeleted).toBe(true)
    // So TMDB's credits and genres stand in
    expect(data.credits).toBeUndefined()
    expect(data.genres).toBeUndefined()
  })

  describe('when the item was re-added', () => {
    const movie = {
      rating_key: 10,
      title: 'The Dark Knight',
      year: 2008,
    } as ItemRow

    // Only rating key 20 is still on the server
    function route(results: Record<string, unknown[]>) {
      fetchMock.mockImplementation(async (cmd, params) =>
        cmd === 'search'
          ? tautulliData({ results_list: results })
          : tautulliData(
              String(params?.rating_key) === '20' ? { thumb: '/new' } : {},
            ),
      )
    }

    it('finds it by its title and year', async () => {
      route({
        movie: [
          { rating_key: '30', title: 'The Dark Knight', year: '2011' },
          { rating_key: '20', title: 'The Dark Knight', year: '2008' },
        ],
      })

      await expect(getTautulliMediaData(movie, 'movie')).resolves.toMatchObject(
        { isDeleted: false, thumb: '/new', ratingKey: 20 },
      )
    })

    it('finds it by its saved IDs', async () => {
      vi.mocked(getSnapshot).mockResolvedValue({
        ids: { imdb: null, tmdb: 155, tvdb: null },
        year: null,
      } as never)
      route({
        movie: [
          { rating_key: '30', title: 'The Dark Knight', guids: ['tmdb://1'] },
          { rating_key: '20', title: 'The Dark Knight', guids: ['tmdb://155'] },
        ],
      })

      await expect(getTautulliMediaData(movie, 'movie')).resolves.toMatchObject(
        { isDeleted: false, ratingKey: 20 },
      )
    })

    it('leaves it deleted when nothing matches', async () => {
      route({
        movie: [{ rating_key: '20', title: 'The Dark Knight', year: '2011' }],
        show: [{ rating_key: '20', title: 'The Dark Knight', year: '2008' }],
      })

      const data = await getTautulliMediaData(movie, 'movie')

      expect(data.isDeleted).toBe(true)
      expect(data.ratingKey).toBeUndefined()
    })

    it('takes a show without a year only when its title is the only one', async () => {
      const show = { rating_key: 10, title: 'Shrinking' } as ItemRow

      route({ show: [{ rating_key: '20', title: 'Shrinking' }] })
      await expect(getTautulliMediaData(show, 'tv')).resolves.toMatchObject({
        isDeleted: false,
        ratingKey: 20,
      })

      route({
        show: [
          { rating_key: '20', title: 'Shrinking' },
          { rating_key: '30', title: 'Shrinking' },
        ],
      })
      await expect(getTautulliMediaData(show, 'tv')).resolves.toMatchObject({
        isDeleted: true,
      })
    })
  })

  it('does not mark an item deleted when the lookup fails', async () => {
    fetchMock.mockResolvedValue(null)

    const data = await getTautulliMediaData(item, 'movie')

    expect(data.isDeleted).toBe(false)
  })
})

// Tautulli's plays, in the libraries they were read from
function play(userId: string, overrides: Partial<Play> = {}): Play {
  return {
    id: `${userId}-${overrides.title ?? 'Dune'}-${Math.random()}`,
    startedAt: Date.parse('2026-02-01T20:00:00Z'),
    mediaType: 'movie',
    durationMs: 30 * 60 * 1000,
    percentComplete: null,
    title: 'Dune',
    showTitle: null,
    artistName: null,
    parentRatingKey: null,
    albumTitle: null,
    albumYear: null,
    albumThumb: null,
    pausedMs: null,
    year: 2021,
    thumb: '',
    ratingKey: '10',
    grandparentRatingKey: null,
    mediaId: null,
    showMediaId: null,
    imdbId: null,
    tmdbId: null,
    identityId: userId,
    avatar: '',
    seasonNumber: null,
    episodeNumber: null,
    transcodeDecision: null,
    lengthMs: null,
    ...overrides,
  }
}

function mockServer(plays: Play[]) {
  vi.mocked(getTautulliPlays).mockResolvedValue(plays)
  fetchMock.mockImplementation(async (query) => {
    switch (query) {
      case 'get_users':
        return tautulliData(
          ['1', '3', '5'].map((id) => ({
            user_id: Number(id),
            username: `user${id}`,
            friendly_name: `User ${id}`,
            is_active: 1,
          })),
        )
      case 'get_libraries':
        return tautulliData([library('1', 'movie'), library('2', 'show')])
    }

    return null
  })
}

describe('getLibraries', () => {
  const libraries = [library('1', 'movie'), library('2', 'show')]

  function countRequests() {
    return fetchMock.mock.calls.filter(([query]) => query === 'get_libraries')
      .length
  }

  beforeEach(() => {
    vi.mocked(getSettings)().general.isOutsideAccess = true
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shares one request between everything that asks at once', async () => {
    let answer: (response: never) => void = () => {}

    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )

    const asked = [
      tautulliSource.getLibraries(),
      tautulliSource.getLibraries(),
      tautulliSource.isReachable(),
      tautulliSource.getHistoryReaders(),
    ]

    answer(tautulliData(libraries))

    const [first, second, isReachable] = await Promise.all(asked)

    expect(first).toEqual(libraries)
    expect(second).toEqual(libraries)
    expect(isReachable).toBe(true)
    expect(countRequests()).toBe(1)
  })

  it('keeps the answer for five minutes', async () => {
    fetchMock.mockResolvedValue(tautulliData(libraries))

    await tautulliSource.getLibraries()
    vi.advanceTimersByTime(5 * 60 * 1000 - 1)

    await expect(tautulliSource.getLibraries()).resolves.toEqual(libraries)
    expect(countRequests()).toBe(1)
  })

  it('gives the kept answer while a newer one is on its way', async () => {
    const newer = [...libraries, library('3', 'artist')]

    let answer: (response: never) => void = () => {}

    fetchMock.mockResolvedValueOnce(tautulliData(libraries))
    await tautulliSource.getLibraries()

    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    vi.advanceTimersByTime(5 * 60 * 1000)

    await expect(tautulliSource.getLibraries()).resolves.toEqual(libraries)
    await expect(tautulliSource.getLibraries()).resolves.toEqual(libraries)
    expect(countRequests()).toBe(2)

    answer(tautulliData(newer))
    await vi.waitFor(async () =>
      expect(await tautulliSource.getLibraries()).toEqual(newer),
    )
    expect(countRequests()).toBe(2)
  })

  it('waits for a new answer when asked for a fresh one', async () => {
    const newer = [...libraries, library('3', 'artist')]

    let answer: (response: never) => void = () => {}

    fetchMock.mockResolvedValueOnce(tautulliData(libraries))
    await tautulliSource.getLibraries()

    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )

    const fresh = [
      tautulliSource.getLibraries({ fresh: true }),
      tautulliSource.getLibraries({ fresh: true }),
    ]

    // Everything else still gets the kept one in the meantime
    await expect(tautulliSource.getLibraries()).resolves.toEqual(libraries)
    answer(tautulliData(newer))

    await expect(Promise.all(fresh)).resolves.toEqual([newer, newer])
    await expect(tautulliSource.getLibraries()).resolves.toEqual(newer)
    expect(countRequests()).toBe(2)
  })

  it('falls back to the saved libraries once a newer answer fails', async () => {
    fetchMock.mockResolvedValueOnce(tautulliData(libraries))
    await tautulliSource.getLibraries()

    fetchMock.mockResolvedValue(null)
    vi.mocked(getSnapshot).mockResolvedValue([library('9', 'movie')] as never)
    vi.advanceTimersByTime(5 * 60 * 1000)

    // Still the kept one, as the request that fails was only just made
    await expect(tautulliSource.getLibraries()).resolves.toEqual(libraries)
    await expect(tautulliSource.isReachable()).resolves.toBe(false)
    await expect(tautulliSource.getLibraries()).resolves.toEqual([
      library('9', 'movie'),
    ])
  })

  it('asks again after an empty answer, which Tautulli gives while Plex is down', async () => {
    fetchMock.mockResolvedValueOnce(tautulliData([]))
    fetchMock.mockResolvedValueOnce(tautulliData(libraries))

    await expect(tautulliSource.getLibraries()).resolves.toEqual([])
    await expect(tautulliSource.getLibraries()).resolves.toEqual(libraries)
    expect(countRequests()).toBe(2)
  })

  it('asks another Tautulli for its own libraries', async () => {
    const settings = vi.mocked(getSettings)()

    fetchMock.mockResolvedValueOnce(tautulliData(libraries))
    await tautulliSource.getLibraries()

    settings.connection.tautulliUrl = 'http://other:8181'
    fetchMock.mockResolvedValueOnce(tautulliData([library('5', 'artist')]))

    await expect(tautulliSource.getLibraries()).resolves.toEqual([
      library('5', 'artist'),
    ])
    expect(countRequests()).toBe(2)
  })

  it('is unreachable immediately when the host is backed off, even with cached libraries', async () => {
    vi.mocked(getSettings)().connection.tautulliUrl = 'http://tautulli:8181'

    const { markHostDown } = await import('./hostBackoff')

    fetchMock.mockResolvedValue(tautulliData(libraries))
    await tautulliSource.getLibraries()

    await expect(tautulliSource.isReachable()).resolves.toBe(true)

    markHostDown('http://tautulli:8181')

    await expect(tautulliSource.isReachable()).resolves.toBe(false)
    expect(countRequests()).toBe(1)
  })
})

describe('getTotalDuration', () => {
  beforeEach(() => {
    mockServer([play('1', { durationMs: 60 * 60 * 1000 }), play('3')])
  })

  it('leaves out the plays of excluded users', async () => {
    const total = await tautulliSource.getTotalDuration({
      since: '2026-01-01',
      libraries: [library('1', 'movie')],
    })

    expect(total).toBe(3600)
    expect(getTautulliPlays).toHaveBeenCalledWith('2026-01-01', [
      library('1', 'movie'),
    ])
  })

  it('counts an excluded user when asking for them', async () => {
    const total = await tautulliSource.getTotalDuration({
      since: '2026-01-01',
      userId: '3',
      libraries: [library('1', 'movie')],
    })

    expect(total).toBe(30 * 60)
  })

  it('reads every library without libraries, active or not', async () => {
    await tautulliSource.getTotalDuration({ since: '2026-01-01' })

    expect(getTautulliPlays).toHaveBeenCalledWith('2026-01-01', [
      library('1', 'movie'),
      library('2', 'show'),
    ])
  })
})

describe('getTopItems', () => {
  const artists = ['Smilers', 'Ewert', 'Terminaator'].map((artistName) =>
    play('1', { mediaType: 'track', title: 'Song', artistName }),
  )

  it('leaves out the plays of excluded users', async () => {
    mockServer([
      ...Array.from({ length: 3 }, () => play('3', { title: 'Dune' })),
      play('1', { title: 'Heat', year: 1995, ratingKey: '20' }),
    ])

    const { items } = await tautulliSource.getTopItems(library('1', 'movie'), {
      since: '2026-01-01',
      count: 5,
    })

    expect(items.map((item) => item.title)).toEqual(['Heat'])
  })

  it('counts how many users watched each item', async () => {
    mockServer([play('1'), play('5'), play('5')])

    const { items } = await tautulliSource.getTopItems(library('1', 'movie'), {
      since: '2026-01-01',
      count: 5,
    })

    expect(items[0]).toMatchObject({ total_plays: 3, users_watched: 2 })
  })

  it('tells whether the ranking goes on past the count', async () => {
    mockServer(artists)

    const twoOfThree = await tautulliSource.getTopItems(
      library('3', 'artist'),
      { since: '2026-01-01', count: 2 },
    )
    const all = await tautulliSource.getTopItems(library('3', 'artist'), {
      since: '2026-01-01',
      count: 3,
    })

    expect(twoOfThree.items).toHaveLength(2)
    expect(twoOfThree.hasMore).toBe(true)
    expect(all.hasMore).toBe(false)
  })
})

describe('getMediaStats', () => {
  it('only has a duration for the media types of the libraries', async () => {
    mockServer([play('5'), play('5'), play('5', { mediaType: 'episode' })])

    const stats = await tautulliSource.getMediaStats(
      '5',
      [library('1', 'movie')],
      { since: '2026-01-01' },
    )

    expect(stats).toEqual({
      movies: { count: 2, duration: 3600 },
      shows: { count: 1, duration: null },
      audio: { count: 0, duration: null },
    })
  })
})

describe('getInactiveUser', () => {
  it('keeps only what a ranking row shows', async () => {
    fetchMock.mockResolvedValue(
      tautulliData({
        user_id: 7,
        username: 'alice',
        friendly_name: 'Alice',
        user_thumb: 'https://plex.tv/users/a/avatar',
        email: 'alice@example.com',
        shared_libraries: ['1', '2'],
      }),
    )

    const row = await tautulliSource.getInactiveUser('7')

    expect(row).toMatchObject({
      user_id: 7,
      user: 'alice',
      friendly_name: 'Alice',
      user_thumb: 'https://plex.tv/users/a/avatar',
      total_duration: 0,
    })
    expect(JSON.stringify(row)).not.toContain('alice@example.com')
    expect(row).not.toHaveProperty('shared_libraries')
  })

  it('returns null for an unknown user', async () => {
    fetchMock.mockResolvedValue(tautulliData({}))

    await expect(tautulliSource.getInactiveUser('8')).resolves.toBeNull()
  })
})

describe('while Tautulli is down', () => {
  const KEY = 'tautulli|http://tautulli:8181'
  const users = ['1', '3', '7'].map((id) => ({
    user_id: Number(id),
    username: `user${id}`,
    friendly_name: `User ${id}`,
    user_thumb: '',
    is_active: 1,
  }))

  function useSnapshot(answers: Record<string, unknown>) {
    vi.mocked(getSnapshot).mockImplementation(
      async (key: string) => (answers[key] ?? null) as never,
    )
  }

  beforeEach(() => {
    const settings: Settings = cloneDeep(DEFAULT_SETTINGS)

    settings.connection.tautulliUrl = 'http://tautulli:8181'
    settings.general.excludedUsers = ['3']
    settings.general.isOutsideAccess = true
    vi.mocked(getSettings).mockReturnValue(settings)
  })

  it('saves the users without their emails or tokens', async () => {
    fetchMock.mockResolvedValue(
      tautulliData([
        {
          ...users[0],
          email: 'user1@example.com',
          server_token: 'secret',
          shared_libraries: ['1'],
        },
      ]),
    )

    await tautulliSource.getUsers()

    expect(saveSnapshot).toHaveBeenCalledWith(`${KEY}|users`, [
      { ...users[0], email: '', shared_libraries: [] },
    ])
  })

  it('lists the saved users', async () => {
    fetchMock.mockResolvedValue(null)
    useSnapshot({ [`${KEY}|users`]: users })

    const result = await tautulliSource.getUsers()

    expect(result.map((user) => user.user_id)).toEqual([1, 3, 7])
  })

  it('still leaves out the plays of excluded users', async () => {
    vi.mocked(getTautulliPlays).mockResolvedValue([
      play('1', { durationMs: 60 * 60 * 1000 }),
      play('3'),
    ])
    fetchMock.mockResolvedValue(null)
    useSnapshot({ [`${KEY}|users`]: users })

    const total = await tautulliSource.getTotalDuration({
      since: '2026-01-01',
      libraries: [library('1', 'movie')],
    })

    expect(total).toBe(3600)
  })

  it('counts no plays when the users are unknown and some are excluded', async () => {
    vi.mocked(getTautulliPlays).mockResolvedValue([play('1'), play('3')])
    fetchMock.mockResolvedValue(null)

    const total = await tautulliSource.getTotalDuration({
      since: '2026-01-01',
      libraries: [library('1', 'movie')],
    })

    expect(total).toBe(0)
  })

  it('returns the saved libraries', async () => {
    fetchMock.mockResolvedValue(null)
    useSnapshot({
      [`${KEY}|libraries`]: [library('1', 'movie'), library('2', 'show')],
    })

    await expect(tautulliSource.getLibraries()).resolves.toEqual([
      library('1', 'movie'),
      library('2', 'show'),
    ])
  })

  it('returns only the libraries that were shared with the signed-in user', async () => {
    const settings = vi.mocked(getSettings)()

    settings.general.isOutsideAccess = false
    settings.setupComplete = true
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: '7' } })
    fetchMock.mockResolvedValue(null)
    useSnapshot({
      [`${KEY}|libraries`]: [library('1', 'movie'), library('2', 'show')],
      [`${KEY}|sharedLibraries|7`]: ['2'],
    })

    await expect(tautulliSource.getLibraries()).resolves.toEqual([
      library('2', 'show'),
    ])
  })

  it('returns the libraries shared with the user asked for, whoever is signed in', async () => {
    const settings = vi.mocked(getSettings)()

    settings.general.isOutsideAccess = false
    settings.setupComplete = true
    vi.mocked(getServerSession).mockResolvedValue(null)
    fetchMock.mockResolvedValue(null)
    useSnapshot({
      [`${KEY}|libraries`]: [library('1', 'movie'), library('2', 'show')],
      [`${KEY}|sharedLibraries|7`]: ['2'],
    })

    await expect(tautulliSource.getLibraries()).resolves.toEqual([])
    await expect(tautulliSource.getLibraries({ userId: '7' })).resolves.toEqual(
      [library('2', 'show')],
    )
    expect(getServerSession).toHaveBeenCalledTimes(1)
  })

  it('returns every library with nobody signed in when asked for all', async () => {
    const settings = vi.mocked(getSettings)()

    settings.general.isOutsideAccess = false
    settings.setupComplete = true
    fetchMock.mockResolvedValue(null)
    useSnapshot({
      [`${KEY}|libraries`]: [library('1', 'movie'), library('2', 'show')],
    })

    await expect(tautulliSource.getLibraries({ isAll: true })).resolves.toEqual(
      [library('1', 'movie'), library('2', 'show')],
    )
    expect(getServerSession).not.toHaveBeenCalled()
  })

  it('finds an inactive user in the saved users', async () => {
    fetchMock.mockResolvedValue(null)
    useSnapshot({ [`${KEY}|users`]: users })

    await expect(tautulliSource.getInactiveUser('7')).resolves.toMatchObject({
      user_id: 7,
      user: 'user7',
      friendly_name: 'User 7',
    })
  })

  describe('item lookups', () => {
    const item = { rating_key: 10 } as ItemRow
    const media = {
      ids: { imdb: 'tt5753856', tmdb: 70523, tvdb: 334824 },
      year: 2017,
    }

    it("saves the item's IDs and year", async () => {
      fetchMock.mockResolvedValue(
        tautulliData({
          year: '2017',
          guids: ['imdb://tt5753856', 'tmdb://70523', 'tvdb://334824'],
        }),
      )

      await getTautulliMediaData(item, 'movie')

      expect(saveSnapshot).toHaveBeenCalledWith(`${KEY}|media|10`, media)
    })

    it('does not save the IDs of a deleted item', async () => {
      fetchMock.mockResolvedValue(tautulliData({}))

      await getTautulliMediaData(item, 'movie')

      expect(saveSnapshot).not.toHaveBeenCalled()
    })

    it("returns the item's saved IDs and year", async () => {
      fetchMock.mockResolvedValue(null)
      useSnapshot({ [`${KEY}|media|10`]: media })

      await expect(getTautulliMediaData(item, 'movie')).resolves.toEqual({
        thumb: '',
        isDeleted: false,
        ...media,
      })
    })
  })
})

describe('getServerUser', () => {
  const jane = { email: 'jane@example.com', is_active: 1, is_admin: 0 }

  it('finds an active user with the same email', async () => {
    fetchMock.mockResolvedValue(tautulliData({ ...jane, is_admin: 1 }))

    await expect(
      tautulliSource.getServerUser('5', 'jane@example.com'),
    ).resolves.toEqual({ status: 'member', isAdmin: true })
    expect(fetchMock).toHaveBeenCalledWith('get_user', { user_id: '5' })
  })

  it('does not count a user who is inactive or has another email', async () => {
    fetchMock.mockResolvedValue(tautulliData({ ...jane, is_active: 0 }))

    await expect(
      tautulliSource.getServerUser('5', 'jane@example.com'),
    ).resolves.toEqual({ status: 'notMember' })

    fetchMock.mockResolvedValue(tautulliData(jane))

    await expect(
      tautulliSource.getServerUser('5', 'john@example.com'),
    ).resolves.toEqual({ status: 'notMember' })
  })

  it('reports an outage when Tautulli does not answer', async () => {
    fetchMock.mockResolvedValue(null)

    await expect(
      tautulliSource.getServerUser('5', 'jane@example.com'),
    ).resolves.toEqual({ status: 'unavailable' })
  })
})

describe('getFirstPlay', () => {
  it('asks for the oldest play and names the show of an episode', async () => {
    fetchMock.mockResolvedValue(
      tautulliData({
        data: [
          { date: 1615766400, title: 'Pilot', grandparent_title: 'The Office' },
        ],
      }),
    )

    await expect(tautulliSource.getFirstPlay('5')).resolves.toEqual({
      date: '2021-03-15T00:00:00.000Z',
      title: 'The Office',
      // The row has too little for a play
      play: null,
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'get_history',
      { user_id: '5', order_column: 'date', order_dir: 'asc', length: 1 },
      true,
    )
  })

  it('uses the title of a movie', async () => {
    fetchMock.mockResolvedValue(
      tautulliData({
        data: [{ date: 1615766400, title: 'Heat', grandparent_title: '' }],
      }),
    )

    await expect(tautulliSource.getFirstPlay('5')).resolves.toMatchObject({
      title: 'Heat',
    })
  })

  it('is null without plays or an answer', async () => {
    fetchMock.mockResolvedValue(tautulliData({ data: [] }))

    await expect(tautulliSource.getFirstPlay('5')).resolves.toBeNull()

    fetchMock.mockResolvedValue(null)

    await expect(tautulliSource.getFirstPlay('5')).resolves.toBeNull()
  })
})
