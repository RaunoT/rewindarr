import { Play } from '@/types/playHistory'
import { describe, expect, it } from 'vitest'
import { getPersonalParity } from './rewindParity'

function play(overrides: Partial<Play> = {}): Play {
  return {
    id: '1',
    startedAt: 1,
    mediaType: 'movie',
    durationMs: 60000,
    lengthMs: null,
    percentComplete: 100,
    title: 'Film',
    showTitle: null,
    artistName: null,
    parentRatingKey: null,
    albumTitle: null,
    albumYear: null,
    albumThumb: null,
    pausedMs: null,
    year: 2000,
    thumb: '',
    ratingKey: null,
    grandparentRatingKey: null,
    mediaId: null,
    showMediaId: null,
    imdbId: null,
    tmdbId: null,
    identityId: '1',
    avatar: '',
    seasonNumber: null,
    episodeNumber: null,
    transcodeDecision: null,
    ...overrides,
  }
}

describe('personal recap parity', () => {
  it('omits ambiguous albums and invalid durations without losing valid tracks', () => {
    const result = getPersonalParity(
      [
        play({
          mediaType: 'track',
          title: 'Known track',
          albumTitle: 'Unknown artist',
          durationMs: 64000,
        }),
        play({ mediaType: 'track', title: 'Invalid track', durationMs: -5000 }),
      ],
      50,
      10,
      2026,
    ).music

    expect(result.uniqueTracks).toBe(1)
    expect(result.tracks.duration.map((track) => track.title)).toEqual([
      'Known track',
    ])
    expect(result.albums.duration).toEqual([])
    expect(result.oldestAlbum).toBeNull()
  })

  it('ranks all tracks and albums before limiting, and counts distinct qualifying tracks', () => {
    const track = (
      title: string,
      artistName: string,
      albumTitle: string,
      albumYear: number,
      durationMs: number,
      id: string,
    ) =>
      play({
        id,
        mediaType: 'track',
        title,
        artistName,
        albumTitle,
        albumYear,
        durationMs,
      })
    const plays = [
      track('One', 'A', 'Alpha', 2000, 150000, '1'),
      track('One', 'A', 'Alpha', 2000, 150000, '2'),
      track('Two', 'A', 'Alpha', 2000, 400000, '3'),
      ...Array.from({ length: 4 }, (_, i) =>
        track('Three', 'B', 'Beta', 1990, 60000, `b${i}`),
      ),
      track('Four', 'B', 'Unknown', 2001, 50000, '4'),
      track('Short', 'B', 'Beta', 1990, 10000, '5'),
    ]
    const result = getPersonalParity(plays, 50, 1, 2026).music

    expect(result.uniqueTracks).toBe(4)
    expect(result.tracks.duration[0].title).toBe('Two')
    expect(result.tracks.plays[0].title).toBe('Three')
    expect(result.albums.duration[0]).toMatchObject({
      title: 'Alpha',
      plays: 3,
      durationMs: 700000,
    })
    expect(result.albums.plays[0].title).toBe('Beta')
    expect(result.oldestAlbum?.title).toBe('Beta')
    expect(result.artists.plays[0].title).toBe('B')
  })

  it('keeps re-added tracks together while separating known different albums', () => {
    const track = (id: string, albumTitle: string | null, ratingKey: string) =>
      play({
        id,
        mediaType: 'track',
        title: 'Song',
        artistName: 'Artist',
        albumTitle,
        ratingKey,
      })
    const result = getPersonalParity(
      [
        track('1', 'Studio', 'old'),
        track('2', 'Studio', 'new'),
        track('3', 'Live', 'live'),
      ],
      50,
      10,
      2026,
    ).music

    expect(result.uniqueTracks).toBe(2)
    expect(result.tracks.plays.map((row) => [row.album, row.plays])).toEqual([
      ['Studio', 2],
      ['Live', 1],
    ])

    const withUnknown = getPersonalParity(
      [track('1', 'Studio', 'old'), track('2', null, 'new')],
      50,
      10,
      2026,
    ).music

    expect(withUnknown.uniqueTracks).toBe(1)
    expect(withUnknown.tracks.plays[0].plays).toBe(2)
  })

  it('ranks movies and shows independently before limiting and counts distinct qualifying titles', () => {
    const movie = (
      title: string,
      durationMs: number,
      mediaId: string | null = null,
    ) => play({ title, durationMs, mediaId })
    const show = (
      showTitle: string,
      durationMs: number,
      showMediaId: string | null = null,
    ) =>
      play({
        mediaType: 'episode',
        title: 'Episode',
        showTitle,
        durationMs,
        showMediaId,
      })
    const result = getPersonalParity(
      [
        movie('Long', 200000),
        movie('Frequent', 60000),
        movie('Frequent', 60000),
        movie('Same', 60000, 'movie-a'),
        movie('Same', 60000, 'movie-b'),
        movie('Short', 1000),
        show('Long show', 200000),
        show('Frequent show', 60000),
        show('Frequent show', 60000),
        show('Same show', 60000, 'show-a'),
        show('Same show', 60000, 'show-b'),
        show('Short show', 1000),
      ],
      50,
      1,
      2026,
    )

    expect(result.movies.rankings.duration[0].title).toBe('Long')
    expect(result.movies.rankings.plays[0].title).toBe('Frequent')
    expect(result.movies.uniqueMovies).toBe(4)
    expect(result.shows.rankings.duration[0].title).toBe('Long show')
    expect(result.shows.rankings.plays[0].title).toBe('Frequent show')
    expect(result.shows.uniqueShows).toBe(4)
  })

  it('sorts equal rounded seconds using the original milliseconds', () => {
    const result = getPersonalParity(
      [
        play({ title: 'A', durationMs: 60001 }),
        play({ title: 'Z', durationMs: 60002 }),
      ],
      50,
      1,
      2026,
    )

    expect(result.movies.rankings.duration[0].title).toBe('Z')
    expect(result.movies.rankings.plays[0].title).toBe('Z')
  })

  it('separates same-named episodes by rating key without season or episode numbers', () => {
    const ep = (ratingKey: string, durationMs: number) =>
      play({
        mediaType: 'episode',
        showTitle: 'Series',
        title: 'Pilot',
        ratingKey,
        durationMs,
      })
    const result = getPersonalParity(
      [ep('one', 120000), ep('two', 180000)],
      50,
      10,
      2026,
    )

    expect(result.shows.longestEpisode).toMatchObject({
      title: 'Pilot',
      durationMs: 180000,
      plays: 1,
    })
  })

  it('uses the latest valid movie completion and distinguishes known and unknown pause data', () => {
    const films = [
      play({ title: 'A', startedAt: 1, percentComplete: 20, pausedMs: 30000 }),
      play({ title: 'A', startedAt: 2, percentComplete: 80, pausedMs: 90000 }),
      play({ title: 'B', percentComplete: 100, pausedMs: 100000 }),
      play({ title: 'C', percentComplete: null, pausedMs: null }),
    ]
    const movies = getPersonalParity(films, 50, 10, 2026).movies

    expect(movies.averageCompletion).toEqual({ percent: 90, titleCount: 2 })
    expect(movies.mostPaused).toMatchObject({
      item: { title: 'A' },
      pausedMs: 120000,
    })
    expect(movies.pauseCoverage).toBe('partial')
    expect(
      getPersonalParity([play({ pausedMs: 0 })], 50, 10, 2026).movies.mostPaused
        ?.pausedMs,
    ).toBe(0)
    expect(
      getPersonalParity([play({ pausedMs: null })], 50, 10, 2026).movies
        .mostPaused,
    ).toBeNull()
  })

  it('keeps movie and episode metrics separate and chooses the longest episode by duration', () => {
    const ep = (
      title: string,
      showTitle: string,
      durationMs: number,
      year = 1930,
    ) => play({ mediaType: 'episode', title, showTitle, durationMs, year })
    const result = getPersonalParity(
      [
        play({ title: 'Old movie', year: 1940 }),
        ep('A', 'Show', 2400000),
        ep('A', 'Show', 2400000),
        ep('B', 'Show', 1200000),
        ep('B', 'Show', 1200000),
        ep('B', 'Show', 1200000),
        ep('A', 'Other', 60000),
      ],
      50,
      10,
      2026,
    )

    expect(result.movies.oldest?.title).toBe('Old movie')
    expect(result.shows.uniqueShows).toBe(2)
    expect(result.shows.longestEpisode).toMatchObject({
      title: 'A',
      durationMs: 4800000,
      plays: 2,
    })
  })

  it('calculates weighted median and raw percentages only with five eligible groups', () => {
    const movies = [1980, 1990, 2000, 2010, 2020].map((year) =>
      play({ title: `${year}`, year }),
    )
    const result = getPersonalParity(movies, 50, 10, 2026).movies.nostalgia

    expect(result).toMatchObject({
      peakYear: 2000,
      estimatedBirthYear: 1982,
      estimatedAge: 44,
      birthDecade: 1980,
    })
    expect(result?.years.map((y) => y.percent)).toEqual([20, 20, 20, 20, 20])
    expect(
      getPersonalParity(movies.slice(0, 4), 50, 10, 2026).movies.nostalgia,
    ).toBeNull()
    expect(getPersonalParity(movies, 50, 10, 2000).movies.nostalgia).toBeNull()
  })
})
