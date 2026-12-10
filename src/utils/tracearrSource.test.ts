import { Play } from '@/types/playHistory'
import { ItemRow, Library } from '@/types/statsSource'
import { cloneDeep } from 'lodash'
import { getServerSession } from 'next-auth'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import { getJellyfinLibraryAccess } from './fetchJellyfin'
import {
  getTracearrLibraries,
  getTracearrMedia,
  getTracearrPlays,
  getTracearrServerUsers,
  getTracearrUser,
  getTracearrUsers,
  getUnlinkedTracearrOwner,
  saveUnlinkedTracearrOwner,
} from './fetchTracearr'
import getSettings from './getSettings'
import { fetchMediaServerId } from './mediaServer'
import tracearrSource, { getTracearrMediaData } from './tracearrSource'

vi.mock('./fetchTracearr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fetchTracearr')>()),
  getTracearrLibraries: vi.fn(),
  getTracearrMedia: vi.fn(),
  getTracearrPlays: vi.fn(),
  getTracearrServerUsers: vi.fn(),
  getTracearrUser: vi.fn(),
  getTracearrUsers: vi.fn(),
  getUnlinkedTracearrOwner: vi.fn(),
  saveUnlinkedTracearrOwner: vi.fn(),
}))
vi.mock('./getSettings', () => ({ default: vi.fn() }))
vi.mock('./fetchJellyfin', () => ({ getJellyfinLibraryAccess: vi.fn() }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('./mediaServer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./mediaServer')>()),
  fetchMediaServerId: vi.fn(),
}))
vi.mock('./fetchTmdb', () => ({ default: vi.fn() }))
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
    libraryId: null,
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

describe('Jellyfin libraries', () => {
  const MOVIES = 'f137a2dd21bbc1b99aa5c0f6bf02a805'
  const ANIME = 'abebc196cc1b8bbf6f8bb5ca7b5ad6f1'

  function namedLibrary(id: string, name: string): Library {
    return { ...library('movie'), section_id: id, section_name: name }
  }

  const NAMED = [
    namedLibrary(ANIME, 'Anime Movies'),
    namedLibrary(MOVIES, 'Movies'),
  ]

  beforeEach(() => {
    const settings = cloneDeep(DEFAULT_SETTINGS)

    settings.setupComplete = true
    vi.mocked(getSettings).mockReturnValue(settings)
    vi.mocked(getTracearrLibraries).mockResolvedValue(NAMED)
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: '1' } })
  })

  async function libraryIds(
    query?: Parameters<typeof tracearrSource.getLibraries>[0],
  ) {
    return (await tracearrSource.getLibraries(query)).map(
      (library) => library.section_id,
    )
  }

  it('only lists the libraries Jellyfin lets the signed-in user open', async () => {
    vi.mocked(getJellyfinLibraryAccess).mockResolvedValue([MOVIES])

    await expect(libraryIds()).resolves.toEqual([MOVIES])
    expect(getJellyfinLibraryAccess).toHaveBeenCalledWith('1')
  })

  it('lists the libraries of the user asked for', async () => {
    vi.mocked(getJellyfinLibraryAccess).mockResolvedValue([ANIME])

    await expect(libraryIds({ userId: '2' })).resolves.toEqual([ANIME])
    expect(getJellyfinLibraryAccess).toHaveBeenCalledWith('2')
  })

  it('lists every library for a user who can open them all', async () => {
    vi.mocked(getJellyfinLibraryAccess).mockResolvedValue('all')

    await expect(libraryIds()).resolves.toEqual([ANIME, MOVIES])
  })

  it('lists no libraries when Jellyfin cannot say', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(getJellyfinLibraryAccess).mockResolvedValue(null)

    await expect(libraryIds()).resolves.toEqual([])
  })

  it('lists every library for the emails and with outside access', async () => {
    await expect(libraryIds({ isAll: true })).resolves.toEqual([ANIME, MOVIES])

    const settings = cloneDeep(DEFAULT_SETTINGS)

    settings.setupComplete = true
    settings.general.isOutsideAccess = true
    vi.mocked(getSettings).mockReturnValue(settings)

    await expect(libraryIds()).resolves.toEqual([ANIME, MOVIES])
    expect(getJellyfinLibraryAccess).not.toHaveBeenCalled()
  })

  it('shows libraries that each span a media type to everyone', async () => {
    vi.mocked(getTracearrLibraries).mockResolvedValue(LIBRARIES)

    await expect(libraryIds()).resolves.toEqual(['movie', 'show', 'artist'])
    expect(getJellyfinLibraryAccess).not.toHaveBeenCalled()
  })

  it("counts only the plays in the libraries' own items", async () => {
    vi.mocked(getTracearrPlays).mockResolvedValue([
      play({ id: 'movie', libraryId: MOVIES }),
      play({ id: 'anime', libraryId: ANIME }),
      // From another server, whose libraries aren't known
      play({ id: 'other', libraryId: null }),
    ])

    const plays = await tracearrSource.getHistoryPlays({
      since: '2026-01-01',
      libraries: [NAMED[1]],
    })

    expect(plays.map((play) => play.id).sort()).toEqual(['movie', 'other'])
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

describe('checkPlexOwner', () => {
  const owner = {
    identityId: 'owner',
    userId: '',
    username: 'admin',
    friendlyName: 'Admin',
    email: '',
    isAdmin: true,
  }

  function check(owned: string[] | null = ['machine']) {
    return tracearrSource.checkPlexOwner!('42', async () => owned)
  }

  beforeEach(() => {
    const settings = cloneDeep(DEFAULT_SETTINGS)

    settings.connection.mediaServerType = 'plex'
    settings.connection.plexUrl = 'http://plex:32400'
    vi.mocked(getSettings).mockReturnValue(settings)
    vi.mocked(getUnlinkedTracearrOwner).mockResolvedValue(owner)
    vi.mocked(fetchMediaServerId).mockResolvedValue('machine')
    vi.mocked(saveUnlinkedTracearrOwner).mockResolvedValue(true)
  })

  it('saves the plex.tv ID of a user who owns the configured server', async () => {
    await expect(check()).resolves.toBe(true)
    expect(saveUnlinkedTracearrOwner).toHaveBeenCalledWith({
      identityId: 'owner',
      plexId: '42',
    })
  })

  it('does not save a user who owns another server', async () => {
    await expect(check(['other'])).resolves.toBe(true)
    expect(saveUnlinkedTracearrOwner).not.toHaveBeenCalled()
  })

  it('forgets a saved owner who no longer owns the server', async () => {
    vi.mocked(getUnlinkedTracearrOwner).mockResolvedValue({
      ...owner,
      userId: '42',
    })
    vi.mocked(getTracearrUser).mockResolvedValue({ ...owner, userId: '42' })

    await expect(check(['other'])).resolves.toBe(true)
    expect(saveUnlinkedTracearrOwner).toHaveBeenCalledWith(null)
  })

  it('does not ask Plex about a user Tracearr already knows', async () => {
    const owned = vi.fn()

    vi.mocked(getTracearrUser).mockResolvedValue({
      ...owner,
      identityId: 'alice',
      userId: '42',
      isAdmin: false,
    })

    await expect(tracearrSource.checkPlexOwner!('42', owned)).resolves.toBe(
      true,
    )
    expect(owned).not.toHaveBeenCalled()
  })

  it('has nothing to check when Tracearr knows the owner', async () => {
    vi.mocked(getUnlinkedTracearrOwner).mockResolvedValue(undefined)

    await expect(check()).resolves.toBe(true)
    expect(fetchMediaServerId).not.toHaveBeenCalled()
  })

  it('needs a Plex URL to check the owner', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(getSettings).mockReturnValue(cloneDeep(DEFAULT_SETTINGS))

    await expect(check()).resolves.toBe(true)
    expect(saveUnlinkedTracearrOwner).not.toHaveBeenCalled()
  })

  it('reports when the saved owner could not be forgotten', async () => {
    vi.mocked(getUnlinkedTracearrOwner).mockResolvedValue({
      ...owner,
      userId: '42',
    })
    vi.mocked(getTracearrUser).mockResolvedValue({ ...owner, userId: '42' })
    vi.mocked(saveUnlinkedTracearrOwner).mockResolvedValue(false)

    await expect(check(['other'])).resolves.toBe(false)
  })

  it('reports when plex.tv does not answer', async () => {
    await expect(check(null)).resolves.toBe(false)
    expect(saveUnlinkedTracearrOwner).not.toHaveBeenCalled()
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
