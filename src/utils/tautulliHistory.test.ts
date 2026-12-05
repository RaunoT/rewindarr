import { Settings } from '@/types/settings'
import { Library } from '@/types/statsSource'
import { TautulliHistoryRow } from '@/types/tautulli'
import { cloneDeep } from 'lodash'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import fetchTautulli from './fetchTautulli'
import getSettings from './getSettings'
import { getTautulliHistoryReaders, toTautulliPlay } from './tautulliHistory'

vi.mock('./fetchTautulli', () => ({ default: vi.fn() }))
vi.mock('./getSettings', () => ({ default: vi.fn() }))
vi.mock('./sourceSnapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sourceSnapshot')>()),
  dropStaleSnapshots: vi.fn(),
}))

const fetchMock = vi.mocked(fetchTautulli)
const started = Date.parse('2026-10-01T20:00:00Z') / 1000

function row(overrides: Partial<TautulliHistoryRow> = {}): TautulliHistoryRow {
  return {
    reference_id: 100,
    started,
    date: started,
    play_duration: 3600,
    duration: 4000,
    percent_complete: 90,
    media_type: 'movie',
    title: 'Dune',
    grandparent_title: '',
    year: 2021,
    thumb: '/library/metadata/10/thumb/1700000000',
    rating_key: 10,
    grandparent_rating_key: '',
    user_id: 42,
    user_thumb: 'https://plex.tv/users/42/avatar',
    ...overrides,
  } as TautulliHistoryRow
}

function library(id: string, type: string): Library {
  return {
    section_id: id,
    section_name: id,
    section_type: type as Library['section_type'],
    count: '1',
    parent_count: '0',
    child_count: '0',
    is_active: 1,
  }
}

function historyResponse(rows: TautulliHistoryRow[], total = rows.length) {
  return {
    response: {
      result: 'success',
      data: { data: rows, recordsFiltered: total },
    },
  } as never
}

beforeEach(() => {
  delete (globalThis as { rewindarrTautulliFirstPlays?: unknown })
    .rewindarrTautulliFirstPlays

  const settings: Settings = cloneDeep(DEFAULT_SETTINGS)

  settings.connection.tautulliUrl = 'http://tautulli:8181'
  settings.connection.tautulliApiKey = 'secret-api-key'
  vi.resetAllMocks()
  vi.mocked(getSettings).mockReturnValue(settings)
})

describe('toTautulliPlay', () => {
  it('turns a grouped row into a play', () => {
    expect(toTautulliPlay(row())).toEqual({
      id: '100',
      startedAt: started * 1000,
      mediaType: 'movie',
      durationMs: 3600 * 1000,
      percentComplete: 90,
      title: 'Dune',
      showTitle: null,
      artistName: null,
      parentRatingKey: null,
      albumTitle: null,
      albumYear: null,
      albumThumb: null,
      pausedMs: null,
      year: 2021,
      thumb: '/library/metadata/10/thumb/1700000000',
      ratingKey: '10',
      grandparentRatingKey: null,
      mediaId: null,
      showMediaId: null,
      imdbId: null,
      tmdbId: null,
      identityId: '42',
      avatar: 'https://plex.tv/users/42/avatar',
      seasonNumber: null,
      episodeNumber: null,
      transcodeDecision: null,
      lengthMs: null,
    })
  })

  it('maps a grouped track and its already summed pause duration', () => {
    expect(
      toTautulliPlay(
        row({
          media_type: 'track',
          parent_title: 'Album',
          parent_rating_key: 'abc',
          parent_thumb: '/album',
          paused_counter: 12,
        }),
      ),
    ).toMatchObject({
      albumTitle: 'Album',
      parentRatingKey: 'abc',
      albumThumb: '/album',
      albumYear: null,
      pausedMs: 12000,
    })
  })

  it('distinguishes zero pause from missing and invalid values', () => {
    expect(toTautulliPlay(row({ paused_counter: 0 }))?.pausedMs).toBe(0)
    for (const paused_counter of [null, '', -1, 'bad']) {
      expect(toTautulliPlay(row({ paused_counter }))?.pausedMs).toBeNull()
    }
  })

  it('keeps 0% for a play that barely started', () => {
    const play = toTautulliPlay(row({ percent_complete: 0, play_duration: 40 }))

    expect(play?.percentComplete).toBe(0)
  })

  it('has no percent complete for an item Tautulli has no length for', () => {
    // A whole track, which Tautulli has no length for
    const track = toTautulliPlay(
      row({ percent_complete: 0, play_duration: 200 }),
    )

    expect(track?.percentComplete).toBe(null)
    expect(
      toTautulliPlay(row({ percent_complete: null }))?.percentComplete,
    ).toBe(null)
  })

  it('keeps the episode numbers and how it played', () => {
    const play = toTautulliPlay(
      row({
        media_type: 'episode',
        parent_media_index: '0',
        media_index: 3,
        transcode_decision: 'copy',
      }),
    )

    expect(play).toMatchObject({
      seasonNumber: 0,
      episodeNumber: 3,
      transcodeDecision: 'copy',
      lengthMs: null,
    })
  })

  it('has no episode numbers when Tautulli has none', () => {
    const movie = toTautulliPlay(
      row({ parent_media_index: '', media_index: '' }),
    )
    const episode = toTautulliPlay(
      row({ media_type: 'episode', parent_media_index: '', media_index: '' }),
    )

    expect(movie).toMatchObject({
      seasonNumber: null,
      episodeNumber: null,
    })
    expect(episode).toMatchObject({ seasonNumber: null, episodeNumber: null })
  })

  it('orders a resumed play by its last session', () => {
    const play = toTautulliPlay(row({ date: started + 600 }))

    expect(play).toMatchObject({
      startedAt: started * 1000,
      orderedAt: (started + 600) * 1000,
    })
  })

  it('shows the artwork of the show or the artist', () => {
    const episode = toTautulliPlay(
      row({
        media_type: 'episode',
        title: 'Pilot',
        grandparent_title: 'The Office',
        grandparent_rating_key: 30,
        thumb: '/library/metadata/20/thumb/1',
      }),
    )
    const track = toTautulliPlay(
      row({
        media_type: 'track',
        title: 'Song',
        grandparent_title: 'Smilers',
        grandparent_rating_key: 40,
      }),
    )

    expect(episode).toMatchObject({
      showTitle: 'The Office',
      thumb: '/library/metadata/30/thumb',
      grandparentRatingKey: '30',
    })
    expect(track).toMatchObject({
      artistName: 'Smilers',
      thumb: '/library/metadata/40/thumb',
    })
  })

  it('leaves out other media types', () => {
    expect(toTautulliPlay(row({ media_type: 'clip' }))).toBeNull()
  })

  it('leaves out rows with non-finite, null or zero start timestamps and sanitizes numbers', () => {
    for (const started of [
      Number.NaN,
      null as unknown as number,
      undefined as unknown as number,
      0,
    ]) {
      expect(toTautulliPlay(row({ started }))).toBeNull()
    }

    expect(
      toTautulliPlay(
        row({
          date: null as unknown as number,
          play_duration: -10,
          percent_complete: Number.NaN,
        }),
      ),
    ).toMatchObject({
      startedAt: started * 1000,
      durationMs: 0,
      percentComplete: null,
    })
  })
})

describe('getTautulliHistoryReaders', () => {
  it('reads each library on its own, without the API key in its key', () => {
    const readers = getTautulliHistoryReaders([
      library('1', 'movie'),
      library('2', 'photo'),
      library('3', 'show'),
    ])

    expect(readers.map((reader) => reader.key)).toEqual([
      'tautulli|http://tautulli:8181|1',
      'tautulli|http://tautulli:8181|3',
    ])
  })

  it('reads a library’s grouped history in large pages, newest first', async () => {
    const [reader] = getTautulliHistoryReaders([library('1', 'movie')])
    const rows = Array.from({ length: 5000 }, (_, i) =>
      row({ reference_id: i + 1, started: started - i, date: started - i }),
    )

    fetchMock.mockResolvedValue(historyResponse(rows, 7000))

    const page = await reader.readPage()

    expect(fetchMock).toHaveBeenCalledWith('get_history', {
      section_id: '1',
      grouping: 1,
      order_column: 'date',
      order_dir: 'desc',
      start: 0,
      length: 5000,
    })
    expect(page?.plays).toHaveLength(5000)
    expect(page?.oldest).toBe((started - 4999) * 1000)
    expect(page?.cursor).toBe('5000')
  })

  it('ends with the last page', async () => {
    const [reader] = getTautulliHistoryReaders([library('1', 'movie')])

    fetchMock.mockResolvedValue(historyResponse([row()], 5001))

    const page = await reader.readPage('5000')

    expect(fetchMock).toHaveBeenCalledWith(
      'get_history',
      expect.objectContaining({ start: 5000 }),
    )
    expect(page?.cursor).toBeUndefined()
  })

  it('is null when Tautulli does not answer', async () => {
    const [reader] = getTautulliHistoryReaders([library('1', 'movie')])

    fetchMock.mockResolvedValue(null)

    await expect(reader.readPage()).resolves.toBeNull()
  })

  it('finds when the library’s first play started', async () => {
    const [reader] = getTautulliHistoryReaders([library('7', 'movie')])

    fetchMock.mockResolvedValue(
      historyResponse([row({ started: 1262304000, date: 1262305000 })]),
    )

    await expect(reader.getFirstPlayAt()).resolves.toBe(1262304000 * 1000)
    expect(fetchMock).toHaveBeenCalledWith(
      'get_history',
      expect.objectContaining({ section_id: '7', order_dir: 'asc', length: 1 }),
    )
  })

  it('keeps the first-play cache separate per Tautulli URL', async () => {
    fetchMock
      .mockResolvedValueOnce(historyResponse([row({ started: 1262304000 })]))
      .mockResolvedValueOnce(historyResponse([row({ started: 1577836800 })]))

    const [firstServerReader] = getTautulliHistoryReaders([
      library('7', 'movie'),
    ])

    await expect(firstServerReader.getFirstPlayAt()).resolves.toBe(
      1262304000 * 1000,
    )

    const otherSettings = cloneDeep(DEFAULT_SETTINGS)

    otherSettings.connection.tautulliUrl = 'http://other-tautulli:8181'
    vi.mocked(getSettings).mockReturnValue(otherSettings)

    const [secondServerReader] = getTautulliHistoryReaders([
      library('7', 'movie'),
    ])

    await expect(secondServerReader.getFirstPlayAt()).resolves.toBe(
      1577836800 * 1000,
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
