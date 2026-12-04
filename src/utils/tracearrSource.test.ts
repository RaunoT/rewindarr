import { Play } from '@/types/playHistory'
import { ItemRow, Library } from '@/types/statsSource'
import { cloneDeep } from 'lodash'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import {
  claimTracearrOwner,
  clearTracearrOwner,
  getClaimableTracearrOwner,
  getTracearrMedia,
  getTracearrPlays,
  getTracearrServerUsers,
  getTracearrUser,
  getTracearrUsers,
} from './fetchTracearr'
import getSettings from './getSettings'
import {
  fetchLivePlexServerId,
  fetchMediaServerId,
  verifyLivePlexAdminAccess,
} from './mediaServer'
import { getSnapshot } from './sourceSnapshot'
import tracearrSource, { getTracearrMediaData } from './tracearrSource'

vi.mock('./fetchTracearr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fetchTracearr')>()),
  claimTracearrOwner: vi.fn(),
  clearTracearrOwner: vi.fn(),
  getClaimableTracearrOwner: vi.fn(),
  getTracearrMedia: vi.fn(),
  getTracearrPlays: vi.fn(),
  getTracearrServerUsers: vi.fn(),
  getTracearrUser: vi.fn(),
  getTracearrUsers: vi.fn(),
}))
vi.mock('./getSettings', () => ({ default: vi.fn() }))
vi.mock('./fetchTmdb', () => ({ default: vi.fn() }))
vi.mock('./mediaServer', () => ({
  fetchLivePlexServerId: vi.fn(),
  fetchMediaServerId: vi.fn(),
  verifyLivePlexAdminAccess: vi.fn(),
}))
vi.mock('./sourceSnapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sourceSnapshot')>()),
  dropStaleSnapshots: vi.fn(),
  getSnapshot: vi.fn(),
  hasSnapshot: vi.fn(),
  saveSnapshot: vi.fn(),
}))

function library(type: Library['section_type']): Library {
  return {
    section_id: type,
    section_name: type,
    section_type: type,
    count: '1',
    parent_count: '0',
    child_count: '0',
    is_active: 1,
  }
}

const LIBRARIES = [library('movie'), library('show'), library('artist')]

function play(overrides: Partial<Play>): Play {
  return {
    id: 'play',
    startedAt: new Date('2026-02-01').getTime(),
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
    identityId: 'alice',
    avatar: '',
    seasonNumber: null,
    episodeNumber: null,
    transcodeDecision: null,
    lengthMs: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(getSettings).mockReturnValue(cloneDeep(DEFAULT_SETTINGS))
  vi.mocked(getTracearrServerUsers).mockResolvedValue([
    {
      identityId: 'alice',
      userId: '1',
      username: 'alice',
      friendlyName: 'Alice',
      email: '',
      isAdmin: false,
    },
  ])
})

describe('getTracearrMediaData', () => {
  it('keeps the poster of the play and asks Tracearr for the rest', async () => {
    const ids = { imdb: 'tt5753856', tmdb: 70523, tvdb: 334824 }

    vi.mocked(getTracearrMedia).mockResolvedValue({
      isDeleted: true,
      ids,
      year: 2017,
    })

    const data = await getTracearrMediaData({
      thumb: 'http://tracearr/poster',
      media_id: 'm1',
    } as ItemRow)

    expect(getTracearrMedia).toHaveBeenCalledWith('m1')
    expect(data).toEqual({
      thumb: 'http://tracearr/poster',
      isDeleted: true,
      ids,
      year: 2017,
    })
  })
})

describe('getMediaStats', () => {
  it('only has a duration for the media types of the libraries', async () => {
    vi.mocked(getTracearrPlays).mockResolvedValue([
      play({ mediaType: 'movie' }),
      play({ mediaType: 'movie' }),
      play({ mediaType: 'episode' }),
    ])

    const stats = await tracearrSource.getMediaStats('1', [library('movie')], {
      since: '2026-01-01',
    })

    expect(stats).toEqual({
      movies: { count: 2, duration: 120 },
      shows: { count: 0, duration: null },
      audio: { count: 0, duration: null },
    })
  })
})

describe('getTopItems', () => {
  const artists = ['Smilers', 'Ewert', 'Terminaator'].map((artistName) =>
    play({ mediaType: 'track', title: 'Song', artistName }),
  )

  it('tells whether the ranking goes on past the count', async () => {
    vi.mocked(getTracearrPlays).mockResolvedValue(artists)

    const library = LIBRARIES[2]
    const since = '2026-01-01'
    const twoOfThree = await tracearrSource.getTopItems(library, {
      since,
      count: 2,
    })
    const all = await tracearrSource.getTopItems(library, { since, count: 3 })

    expect(twoOfThree.items).toHaveLength(2)
    expect(twoOfThree.hasMore).toBe(true)
    expect(all.items).toHaveLength(3)
    expect(all.hasMore).toBe(false)
  })
})

describe('getPlayedCount', () => {
  it("counts only the library's media type", async () => {
    vi.mocked(getTracearrPlays).mockResolvedValue([
      play({ title: 'Dune' }),
      play({ title: 'Heat' }),
      play({ mediaType: 'episode', title: 'Pilot', showTitle: 'Andor' }),
      play({ mediaType: 'track', title: 'Song', artistName: 'Smilers' }),
    ])

    const count = await tracearrSource.getPlayedCount(library('movie'), {
      since: '2026-01-01',
      userId: '1',
    })

    expect(count).toBe(2)
  })
})

describe('getTopMediaItems', () => {
  async function getTop(plays: Play[]) {
    vi.mocked(getTracearrPlays).mockResolvedValue(plays)

    return tracearrSource.getTopMediaItems('1', LIBRARIES, {
      since: '2026-01-01',
    })
  }

  it('counts imported plays of an artist with the artist', async () => {
    const { audio } = await getTop([
      ...Array.from({ length: 3 }, () =>
        play({
          mediaType: 'track',
          title: 'Song',
          artistName: 'Smilers',
          grandparentRatingKey: '100',
          thumb: 'http://tracearr/smilers',
        }),
      ),
      // Imported history has no rating keys and no posters.
      play({ mediaType: 'track', title: 'Song', artistName: ' smilers ' }),
      play({ mediaType: 'track', title: 'Song', artistName: 'SMILERS' }),
      play({ mediaType: 'track', title: 'Song', artistName: 'Ewert' }),
    ])

    expect(audio).toHaveLength(2)
    expect(audio[0]).toMatchObject({
      title: 'Smilers',
      total_plays: 5,
      total_duration: 300,
      rating_key: 100,
      thumb: 'http://tracearr/smilers',
    })
    expect(audio[1]).toMatchObject({ title: 'Ewert', total_plays: 1 })
  })

  it('shows a re-added artist once, with its current rating key', async () => {
    const { audio } = await getTop([
      play({
        mediaType: 'track',
        artistName: 'Smilers',
        grandparentRatingKey: '100',
        thumb: 'http://tracearr/old',
        startedAt: new Date('2026-02-01').getTime(),
      }),
      play({
        mediaType: 'track',
        artistName: 'Smilers',
        grandparentRatingKey: '200',
        thumb: 'http://tracearr/new',
        startedAt: new Date('2026-03-01').getTime(),
      }),
      play({
        mediaType: 'track',
        artistName: 'Smilers',
        startedAt: new Date('2026-04-01').getTime(),
      }),
    ])

    expect(audio).toHaveLength(1)
    expect(audio[0]).toMatchObject({
      total_plays: 3,
      rating_key: 200,
      grandparent_rating_key: 200,
      thumb: 'http://tracearr/new',
    })
  })

  it('keeps the rating key of an artist without artwork', async () => {
    const { audio } = await getTop([
      play({
        mediaType: 'track',
        artistName: 'Smilers',
        grandparentRatingKey: '100',
        startedAt: new Date('2026-02-01').getTime(),
      }),
      // A newer imported play has neither a rating key nor a poster.
      play({
        mediaType: 'track',
        artistName: 'Smilers',
        startedAt: new Date('2026-03-01').getTime(),
      }),
    ])

    expect(audio).toHaveLength(1)
    expect(audio[0]).toMatchObject({
      total_plays: 2,
      rating_key: 100,
      grandparent_rating_key: 100,
      thumb: '',
    })
  })

  it('takes the poster from another play when the keyed one has none', async () => {
    const { audio } = await getTop([
      play({
        mediaType: 'track',
        artistName: 'Smilers',
        grandparentRatingKey: '100',
        startedAt: new Date('2026-02-01').getTime(),
      }),
      play({
        mediaType: 'track',
        artistName: 'Smilers',
        thumb: 'http://tracearr/smilers',
        startedAt: new Date('2026-03-01').getTime(),
      }),
    ])

    expect(audio[0]).toMatchObject({
      rating_key: 100,
      thumb: 'http://tracearr/smilers',
    })
  })

  it('shows a show once when its episodes have several rating keys', async () => {
    const { shows } = await getTop([
      ...['1', '2', '3'].map((ratingKey, i) =>
        play({
          mediaType: 'episode',
          title: `Episode ${i + 1}`,
          showTitle: 'Game of Thrones',
          grandparentRatingKey: ratingKey,
          showMediaId: 'got',
          thumb: `http://tracearr/got-${ratingKey}`,
          startedAt: new Date(`2026-0${i + 2}-01`).getTime(),
        }),
      ),
      play({
        mediaType: 'episode',
        title: 'Episode 4',
        showTitle: 'Game of Thrones',
        startedAt: new Date('2026-06-01').getTime(),
      }),
    ])

    expect(shows).toHaveLength(1)
    expect(shows[0]).toMatchObject({
      title: 'Game of Thrones',
      total_plays: 4,
      rating_key: 3,
      thumb: 'http://tracearr/got-3',
      media_id: 'got',
    })
  })

  it('counts a movie play without a media id with the same movie', async () => {
    const { movies } = await getTop([
      play({
        title: 'Dune',
        year: 2021,
        mediaId: 'dune-2021',
        ratingKey: '10',
        thumb: 'http://tracearr/dune',
      }),
      play({ title: 'Dune', year: 2021 }),
      play({ title: 'Dune', year: 1984 }),
    ])

    expect(movies).toHaveLength(2)
    expect(movies[0]).toMatchObject({
      title: 'Dune',
      year: 2021,
      total_plays: 2,
      rating_key: 10,
      media_id: 'dune-2021',
    })
    expect(movies[1]).toMatchObject({
      title: 'Dune',
      year: 1984,
      total_plays: 1,
      media_id: null,
    })
  })
})

describe('getServerUser', () => {
  it('finds a user Tracearr lists for the server', async () => {
    vi.mocked(getTracearrUser).mockResolvedValue({
      identityId: 'alice',
      userId: '1',
      username: 'alice',
      friendlyName: 'Alice',
      email: '',
      isAdmin: true,
    })

    await expect(tracearrSource.getServerUser('1', '')).resolves.toEqual({
      status: 'member',
      isAdmin: true,
    })
  })

  it('looks up only by userId', async () => {
    vi.mocked(getTracearrUser).mockResolvedValue({
      identityId: 'alice',
      userId: '1',
      username: 'alice',
      friendlyName: 'Alice',
      email: 'alice@example.com',
      isAdmin: true,
    })

    await expect(
      tracearrSource.getServerUser('1', 'alice@example.com'),
    ).resolves.toEqual({
      status: 'member',
      isAdmin: true,
    })
    expect(getTracearrUser).toHaveBeenCalledWith('1')

    vi.mocked(getTracearrUser).mockResolvedValueOnce({
      identityId: 'owner-uuid',
      userId: '3135018',
      username: 'PlexOwner',
      friendlyName: 'Owner',
      email: '',
      isAdmin: true,
      fromSavedBinding: true,
    })

    await expect(
      tracearrSource.getServerUser('3135018', 'owner@example.com'),
    ).resolves.toEqual({
      status: 'member',
      isAdmin: true,
      needsOwnerRevalidation: true,
    })
  })

  it('does not count a user Tracearr does not list', async () => {
    vi.mocked(getTracearrUser).mockResolvedValue(undefined)

    await expect(tracearrSource.getServerUser('1', '')).resolves.toEqual({
      status: 'notMember',
    })
  })

  it('reports an outage when Tracearr does not answer', async () => {
    vi.mocked(getTracearrUser).mockResolvedValue(null)

    await expect(tracearrSource.getServerUser('1', '')).resolves.toEqual({
      status: 'unavailable',
    })
  })
})

function plexSettings(overrides?: {
  tracearrServerId?: string
  plexUrl?: string
}) {
  const settings = cloneDeep(DEFAULT_SETTINGS)

  settings.connection.statisticsSource = 'tracearr'
  settings.connection.mediaServerType = 'plex'
  settings.connection.tracearrUrl = 'http://tracearr:3000'
  settings.connection.tracearrServerId = overrides?.tracearrServerId ?? 's1'
  settings.connection.plexUrl =
    overrides?.plexUrl !== undefined ? overrides.plexUrl : 'http://plex:32400/'

  return settings
}

describe('claimPlexOwner', () => {
  const historyKey = 'tracearr|http://tracearr:3000|s1'
  const foundOwner = {
    status: 'found' as const,
    owner: {
      historyKey,
      serverId: 's1',
      identityId: 'owner-uuid',
      resolvedFromSavedBinding: false,
    },
  }

  beforeEach(() => {
    vi.mocked(getSettings).mockReturnValue(plexSettings())
    vi.mocked(getClaimableTracearrOwner).mockResolvedValue(foundOwner)
    vi.mocked(fetchLivePlexServerId).mockResolvedValue('machine-1')
    vi.mocked(verifyLivePlexAdminAccess).mockResolvedValue('ok')
    vi.mocked(claimTracearrOwner).mockResolvedValue(true)
    vi.mocked(clearTracearrOwner).mockResolvedValue(true)
  })

  it('binds and admits the owner when live /identity, plex.tv ownership, /accounts admin check, and fresh recheck succeed', async () => {
    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'member', isAdmin: true })
    expect(fetchLivePlexServerId).toHaveBeenCalledWith('http://plex:32400')
    expect(verifyLivePlexAdminAccess).toHaveBeenCalledWith(
      'http://plex:32400',
      'server-token-1',
    )
    expect(getClaimableTracearrOwner).toHaveBeenNthCalledWith(1, '3135018')
    expect(getClaimableTracearrOwner).toHaveBeenNthCalledWith(2, '3135018', {
      fresh: true,
    })
    expect(claimTracearrOwner).toHaveBeenCalledWith(
      historyKey,
      'owner-uuid',
      '3135018',
      expect.objectContaining({
        expectedPrevious: undefined,
        canCommit: expect.any(Function),
      }),
    )
    expect(fetchMediaServerId).not.toHaveBeenCalled()
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('supports ownership transfer via expectedPrevious when a stale saved binding existed', async () => {
    const oldBinding = { identityId: 'owner-uuid', plexId: '111111' }

    vi.mocked(getClaimableTracearrOwner).mockResolvedValue({
      status: 'found',
      owner: {
        historyKey,
        serverId: 's1',
        identityId: 'owner-uuid',
        storedBinding: oldBinding,
        resolvedFromSavedBinding: true,
      },
    })

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'member', isAdmin: true })
    expect(claimTracearrOwner).toHaveBeenCalledWith(
      historyKey,
      'owner-uuid',
      '3135018',
      expect.objectContaining({
        expectedPrevious: oldBinding,
      }),
    )

    // Transfer also passes expectedPrevious when the old binding was not resolved as admin
    const staleIdentityBinding = {
      identityId: 'former-owner-uuid',
      plexId: '222222',
    }

    vi.mocked(getClaimableTracearrOwner).mockResolvedValue({
      status: 'found',
      owner: {
        historyKey,
        serverId: 's1',
        identityId: 'owner-uuid',
        storedBinding: staleIdentityBinding,
        resolvedFromSavedBinding: false,
      },
    })

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'member', isAdmin: true })
    expect(claimTracearrOwner).toHaveBeenLastCalledWith(
      historyKey,
      'owner-uuid',
      '3135018',
      expect.objectContaining({
        expectedPrevious: staleIdentityBinding,
      }),
    )
  })

  it('aborts without committing when settings change mid-claim', async () => {
    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => {
          vi.mocked(getSettings).mockReturnValue(
            plexSettings({ tracearrServerId: 's2' }),
          )

          return [{ id: 'machine-1', accessToken: 'server-token-1' }]
        },
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(claimTracearrOwner).not.toHaveBeenCalled()
  })

  it('aborts without committing when the fresh pre-commit roster recheck changes', async () => {
    vi.mocked(getClaimableTracearrOwner)
      .mockResolvedValueOnce(foundOwner)
      .mockResolvedValueOnce({ status: 'none' })

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })

    vi.mocked(getClaimableTracearrOwner)
      .mockResolvedValueOnce(foundOwner)
      .mockResolvedValueOnce({
        status: 'found',
        owner: {
          historyKey,
          serverId: 's1',
          identityId: 'different-owner-uuid',
          resolvedFromSavedBinding: false,
        },
      })

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })

    // A concurrent owner claiming the same identity mid-verification also aborts
    vi.mocked(getClaimableTracearrOwner)
      .mockResolvedValueOnce(foundOwner)
      .mockResolvedValueOnce({
        status: 'found',
        owner: {
          historyKey,
          serverId: 's1',
          identityId: 'owner-uuid',
          storedBinding: { identityId: 'owner-uuid', plexId: '777777' },
          resolvedFromSavedBinding: true,
        },
      })

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(claimTracearrOwner).not.toHaveBeenCalled()
  })

  it('requires a configured Plex URL and does not fall back to profile matching', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const getOwnedServers = vi.fn(async () => [
      { id: 'machine-1', accessToken: 'server-token-1' },
    ])

    vi.mocked(getSettings).mockReturnValue(plexSettings({ plexUrl: '' }))

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers,
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(getOwnedServers).not.toHaveBeenCalled()
    expect(fetchLivePlexServerId).not.toHaveBeenCalled()
    expect(verifyLivePlexAdminAccess).not.toHaveBeenCalled()
    expect(claimTracearrOwner).not.toHaveBeenCalled()

    vi.mocked(getSettings).mockReturnValue(plexSettings({ plexUrl: '   ' }))

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers,
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(warn).toHaveBeenCalledTimes(2)
    expect(getOwnedServers).not.toHaveBeenCalled()
    expect(fetchLivePlexServerId).not.toHaveBeenCalled()
  })

  it('trims whitespace around plexUrl before calling Plex verification helpers', async () => {
    vi.mocked(getSettings).mockReturnValue(
      plexSettings({ plexUrl: '  http://plex:32400/  ' }),
    )

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'member', isAdmin: true })
    expect(fetchLivePlexServerId).toHaveBeenCalledWith('http://plex:32400')
    expect(verifyLivePlexAdminAccess).toHaveBeenCalledWith(
      'http://plex:32400',
      'server-token-1',
    )
  })

  it('denies immediately without calling Plex when the signing-in user owns no servers', async () => {
    vi.mocked(fetchLivePlexServerId).mockResolvedValueOnce(null)

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [],
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(fetchLivePlexServerId).not.toHaveBeenCalled()
    expect(verifyLivePlexAdminAccess).not.toHaveBeenCalled()
    expect(claimTracearrOwner).not.toHaveBeenCalled()
  })

  it('rejects a user who does not own the live Plex server without calling /accounts', async () => {
    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'other-machine', accessToken: 'other-token' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(verifyLivePlexAdminAccess).not.toHaveBeenCalled()
    expect(claimTracearrOwner).not.toHaveBeenCalled()
  })

  it('rejects when /accounts denies admin access or claimTracearrOwner loses a race', async () => {
    vi.mocked(verifyLivePlexAdminAccess).mockResolvedValueOnce('denied')
    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(claimTracearrOwner).not.toHaveBeenCalled()

    vi.mocked(claimTracearrOwner).mockResolvedValueOnce(false)
    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })
  })

  it('propagates unavailable and notMember states from Tracearr or live Plex checks', async () => {
    const getOwnedServers = vi.fn(async () => [
      { id: 'machine-1', accessToken: 'server-token-1' },
    ])

    vi.mocked(getClaimableTracearrOwner).mockResolvedValueOnce({
      status: 'unavailable',
    })
    await expect(
      tracearrSource.claimPlexOwner!({ userId: '3135018', getOwnedServers }),
    ).resolves.toEqual({ status: 'unavailable' })

    vi.mocked(getClaimableTracearrOwner).mockResolvedValueOnce({
      status: 'none',
    })
    await expect(
      tracearrSource.claimPlexOwner!({ userId: '3135018', getOwnedServers }),
    ).resolves.toEqual({ status: 'notMember' })

    vi.mocked(fetchLivePlexServerId).mockResolvedValueOnce(null)
    vi.mocked(getSnapshot).mockResolvedValue('cached-machine')
    await expect(
      tracearrSource.claimPlexOwner!({ userId: '3135018', getOwnedServers }),
    ).resolves.toEqual({ status: 'unavailable' })

    await expect(
      tracearrSource.claimPlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => null,
      }),
    ).resolves.toEqual({ status: 'unavailable' })

    vi.mocked(verifyLivePlexAdminAccess).mockResolvedValueOnce('unavailable')
    await expect(
      tracearrSource.claimPlexOwner!({ userId: '3135018', getOwnedServers }),
    ).resolves.toEqual({ status: 'unavailable' })

    vi.mocked(getClaimableTracearrOwner)
      .mockResolvedValueOnce(foundOwner)
      .mockResolvedValueOnce({ status: 'unavailable' })
    await expect(
      tracearrSource.claimPlexOwner!({ userId: '3135018', getOwnedServers }),
    ).resolves.toEqual({ status: 'unavailable' })

    expect(claimTracearrOwner).not.toHaveBeenCalled()
  })
})

describe('revalidatePlexOwner', () => {
  const historyKey = 'tracearr|http://tracearr:3000|s1'
  const savedBinding = { identityId: 'owner-uuid', plexId: '3135018' }
  const boundOwner = {
    status: 'found' as const,
    owner: {
      historyKey,
      serverId: 's1',
      identityId: 'owner-uuid',
      storedBinding: savedBinding,
      resolvedFromSavedBinding: true,
    },
  }

  beforeEach(() => {
    vi.mocked(getSettings).mockReturnValue(plexSettings())
    vi.mocked(getClaimableTracearrOwner).mockResolvedValue(boundOwner)
    vi.mocked(fetchLivePlexServerId).mockResolvedValue('machine-1')
    vi.mocked(verifyLivePlexAdminAccess).mockResolvedValue('ok')
    vi.mocked(clearTracearrOwner).mockResolvedValue(true)
  })

  it('never falls back to member when claimable state disappears or Tracearr is unavailable', async () => {
    const getOwnedServers = vi.fn()

    vi.mocked(getClaimableTracearrOwner).mockResolvedValueOnce({
      status: 'unavailable',
    })
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers,
      }),
    ).resolves.toEqual({ status: 'unavailable' })

    vi.mocked(getClaimableTracearrOwner).mockResolvedValueOnce({
      status: 'none',
    })
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers,
      }),
    ).resolves.toEqual({ status: 'notMember' })

    vi.mocked(getClaimableTracearrOwner).mockResolvedValueOnce({
      status: 'found',
      owner: {
        historyKey,
        serverId: 's1',
        identityId: 'owner-uuid',
        storedBinding: { identityId: 'owner-uuid', plexId: 'other-id' },
        resolvedFromSavedBinding: true,
      },
    })
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers,
      }),
    ).resolves.toEqual({ status: 'notMember' })

    vi.mocked(getClaimableTracearrOwner).mockResolvedValueOnce({
      status: 'found',
      owner: {
        historyKey,
        serverId: 's1',
        identityId: 'owner-uuid',
        storedBinding: savedBinding,
        resolvedFromSavedBinding: false,
      },
    })
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers,
      }),
    ).resolves.toEqual({ status: 'notMember' })

    expect(fetchLivePlexServerId).not.toHaveBeenCalled()
    expect(getOwnedServers).not.toHaveBeenCalled()
  })

  it('admits a saved-binding owner when live Plex verification and fresh recheck succeed', async () => {
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'member', isAdmin: true })
    expect(clearTracearrOwner).not.toHaveBeenCalled()
  })

  it('rejects if plexUrl changes during the fresh roster recheck after Plex verification', async () => {
    vi.mocked(getClaimableTracearrOwner)
      .mockResolvedValueOnce(boundOwner)
      .mockImplementationOnce(async () => {
        vi.mocked(getSettings).mockReturnValue(
          plexSettings({ plexUrl: 'http://other-plex:32400' }),
        )

        return boundOwner
      })

    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })
  })

  it('clears the saved binding and rejects when the former owner owns no Plex servers without calling Plex', async () => {
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [],
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(fetchLivePlexServerId).not.toHaveBeenCalled()
    expect(verifyLivePlexAdminAccess).not.toHaveBeenCalled()
    expect(clearTracearrOwner).toHaveBeenCalledWith(
      historyKey,
      savedBinding,
      expect.objectContaining({ canCommit: expect.any(Function) }),
    )
  })

  it('clears the saved binding and rejects when the former owner loses Plex ownership', async () => {
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'other-machine', accessToken: 'other-token' },
        ],
      }),
    ).resolves.toEqual({ status: 'notMember' })
    expect(clearTracearrOwner).toHaveBeenCalledWith(
      historyKey,
      savedBinding,
      expect.objectContaining({ canCommit: expect.any(Function) }),
    )
  })

  it('keeps the binding intact during transient Plex outages', async () => {
    vi.mocked(fetchLivePlexServerId).mockResolvedValueOnce(null)

    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => [
          { id: 'machine-1', accessToken: 'server-token-1' },
        ],
      }),
    ).resolves.toEqual({ status: 'unavailable' })
    expect(clearTracearrOwner).not.toHaveBeenCalled()
  })

  it('does not allow clearTracearrOwner to commit if settings change before clearing', async () => {
    await expect(
      tracearrSource.revalidatePlexOwner!({
        userId: '3135018',
        getOwnedServers: async () => {
          vi.mocked(getSettings).mockReturnValue(
            plexSettings({ tracearrServerId: 's2' }),
          )

          return [{ id: 'other-machine', accessToken: 'other-token' }]
        },
      }),
    ).resolves.toEqual({ status: 'notMember' })

    const clearCall = vi.mocked(clearTracearrOwner).mock.calls[0]

    expect(clearCall?.[2]?.canCommit?.()).toBe(false)
  })
})

describe('getInactiveUser', () => {
  beforeEach(() => {
    vi.mocked(getTracearrUsers).mockResolvedValue([
      {
        is_admin: 0,
        is_restricted: 0,
        is_active: 1,
        user_id: '1',
        friendly_name: 'Alice',
        thumb: '',
        user_thumb: '',
        username: 'alice',
        email: '',
        shared_libraries: [],
      },
    ])
  })

  it('gives a user Tracearr lists a row without plays', async () => {
    await expect(tracearrSource.getInactiveUser('1')).resolves.toMatchObject({
      user: 'alice',
      friendly_name: 'Alice',
      user_id: 1,
      total_duration: 0,
    })
  })

  it('has no row for a user Tracearr does not list', async () => {
    await expect(tracearrSource.getInactiveUser('2')).resolves.toBeNull()
  })
})
