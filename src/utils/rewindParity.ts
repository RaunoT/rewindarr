import { Play } from '@/types/playHistory'
import { ItemRow } from '@/types/statsSource'
import {
  EMPTY_ROW,
  getRatingKey,
  groupPlays,
  isCountedPlay,
  toSourceId,
} from './playStats'

export type Ranked<T> = { duration: T[]; plays: T[] }
export type RankedMusic = {
  key: string
  title: string
  artist: string | null
  album: string | null
  year: number | null
  ratingKey: string | null
  thumb: string | null
  plays: number
  durationMs: number
}
export type Nostalgia = {
  peakYear: number
  estimatedBirthYear: number
  estimatedAge: number
  birthDecade: number
  totalWeightedMinutes: number
  years: { year: number; percent: number }[]
}

type Group = {
  key: string
  plays: Play[]
  item: ItemRow
  durationMs: number
  count: number
}

const normal = (value: string | null | undefined) =>
  (value ?? '').trim().toLowerCase()
const validYear = (
  year: number | null | undefined,
  referenceYear: number,
): year is number =>
  typeof year === 'number' &&
  Number.isInteger(year) &&
  year >= 1888 &&
  year <= referenceYear

function latestPlay(plays: Play[], accept: (play: Play) => boolean) {
  let latest: Play | undefined

  for (const play of plays) {
    if (
      accept(play) &&
      (!latest ||
        play.startedAt > latest.startedAt ||
        (play.startedAt === latest.startedAt && play.id < latest.id))
    ) {
      latest = play
    }
  }

  return latest
}

function groups(plays: Play[], minPercent: number): Group[] {
  return groupPlays(plays).map((items) => {
    const play =
      latestPlay(items, (p) => !!getRatingKey(p) && !!p.thumb) ??
      latestPlay(items, () => true)!
    const title =
      play.mediaType === 'movie'
        ? play.title
        : play.mediaType === 'episode'
          ? play.showTitle || play.title
          : play.artistName || play.title
    const id = getRatingKey(play)
    const durationMs = items.reduce((sum, p) => sum + p.durationMs, 0)
    const count = items.filter((p) => isCountedPlay(p, minPercent)).length
    const key = `${normal(title)}|${play.mediaType === 'movie' ? (play.year ?? '') : ''}|${play.mediaType === 'movie' ? (play.mediaId ?? '') : (play.showMediaId ?? '')}`
    const item: ItemRow = {
      ...EMPTY_ROW,
      total_plays: count,
      total_duration: durationMs / 1000,
      title,
      year: play.mediaType === 'movie' ? play.year : null,
      rating_key: toSourceId(id),
      grandparent_rating_key: toSourceId(id),
      thumb: play.thumb || latestPlay(items, (p) => !!p.thumb)?.thumb || '',
      media_id: play.mediaType === 'movie' ? play.mediaId : play.showMediaId,
      tmdb_id: play.mediaType === 'movie' ? play.tmdbId : null,
      imdb_id: play.mediaType === 'movie' ? play.imdbId : null,
    }

    return {
      key,
      plays: items,
      item,
      durationMs,
      count,
    }
  })
}

function rank<T>(
  items: T[],
  limit: number,
  values: (item: T) => { key: string; durationMs: number; count: number },
): Ranked<T> {
  const compareDuration = (a: T, b: T) => {
    const x = values(a),
      y = values(b)

    return (
      y.durationMs - x.durationMs ||
      y.count - x.count ||
      x.key.localeCompare(y.key)
    )
  }
  const comparePlays = (a: T, b: T) => {
    const x = values(a),
      y = values(b)

    return (
      y.count - x.count ||
      y.durationMs - x.durationMs ||
      x.key.localeCompare(y.key)
    )
  }

  return {
    duration: [...items].sort(compareDuration).slice(0, limit),
    plays: items
      .filter((item) => values(item).count > 0)
      .sort(comparePlays)
      .slice(0, limit),
  }
}

function musicGroups(
  plays: Play[],
  minPercent: number,
  albums: boolean,
): RankedMusic[] {
  const result = new Map<string, RankedMusic>()
  const latest = new Map<string, number>()
  // Re-added tracks get new rating keys. Album titles distinguish recordings
  // when known; an unknown album joins the track only if there is one choice.
  const albumsByTrack = new Map<string, Set<string>>()

  if (!albums) {
    for (const play of plays) {
      const track = `${normal(play.artistName)}|${normal(play.title)}`
      const album = normal(play.albumTitle)

      if (album) {
        const known = albumsByTrack.get(track) ?? new Set<string>()

        known.add(album)
        albumsByTrack.set(track, known)
      }
    }
  }

  for (const play of plays) {
    if (
      albums &&
      (!play.albumTitle?.trim() ||
        (!play.parentRatingKey && !play.artistName?.trim()))
    ) {
      continue
    }

    const track = `${normal(play.artistName)}|${normal(play.title)}`
    const knownAlbums = albumsByTrack.get(track)
    const album =
      normal(play.albumTitle) ||
      (knownAlbums?.size === 1 ? [...knownAlbums][0] : '')
    const key = albums
      ? play.parentRatingKey
        ? `id:${play.parentRatingKey}`
        : `album:${normal(play.artistName)}|${normal(play.albumTitle)}|${play.albumYear ?? ''}`
      : `track:${track}|${album}`
    const row = result.get(key) ?? {
      key,
      title: albums ? play.albumTitle! : play.title,
      artist: play.artistName,
      album: play.albumTitle ?? null,
      year: play.albumYear ?? null,
      ratingKey: null,
      thumb: null,
      plays: 0,
      durationMs: 0,
    }

    row.durationMs += play.durationMs

    if (isCountedPlay(play, minPercent)) row.plays++

    if (!latest.has(key) || play.startedAt > latest.get(key)!) {
      row.ratingKey = albums ? (play.parentRatingKey ?? null) : play.ratingKey
      row.thumb =
        (albums ? play.albumThumb : play.albumThumb || play.thumb) || row.thumb
      row.year = play.albumYear ?? row.year
      latest.set(key, play.startedAt)
    }

    result.set(key, row)
  }

  return [...result.values()]
}

function episodeGroups(shows: Group[], minPercent: number): Group[] {
  return shows.flatMap((show) => {
    const episodes = new Map<string, Play[]>()

    for (const play of show.plays) {
      const key =
        play.seasonNumber !== null &&
        play.episodeNumber !== null &&
        play.seasonNumber >= 0 &&
        play.episodeNumber >= 0
          ? `number:${play.seasonNumber}x${play.episodeNumber}`
          : play.ratingKey
            ? `id:${play.ratingKey}`
            : `title:${normal(play.title) || play.id}`
      const entries = episodes.get(key) ?? []

      entries.push(play)
      episodes.set(key, entries)
    }

    return [...episodes.entries()].map(([key, plays]) => ({
      key: `${show.key}|${key}`,
      plays,
      item: show.item,
      durationMs: plays.reduce((sum, p) => sum + p.durationMs, 0),
      count: plays.filter((p) => isCountedPlay(p, minPercent)).length,
    }))
  })
}

function nostalgia(
  groupsToUse: Group[],
  referenceYear: number,
): Nostalgia | null {
  const years = new Map<number, { raw: number; corrected: number }>()

  let eligible = 0

  for (const group of groupsToUse) {
    const year = latestPlay(group.plays, (p) =>
      validYear(p.year, referenceYear),
    )?.year

    if (
      !validYear(year, referenceYear) ||
      group.count <= 0 ||
      group.durationMs <= 0
    )
      continue

    const raw = (group.durationMs / 60000) * group.count

    if (!Number.isFinite(raw) || raw <= 0) continue

    const multiplier = Math.max(
      0.1,
      Math.log10(Math.min(100, Math.max(0, referenceYear - year)) + 1),
    )
    const value = years.get(year) ?? { raw: 0, corrected: 0 }

    value.raw += raw
    value.corrected += raw * multiplier
    years.set(year, value)
    eligible++
  }

  if (eligible < 5) return null

  const ordered = [...years.entries()].sort(([a], [b]) => a - b)
  const totalRaw = ordered.reduce((sum, [, value]) => sum + value.raw, 0)
  const totalCorrected = ordered.reduce(
    (sum, [, value]) => sum + value.corrected,
    0,
  )

  let cumulative = 0

  const peakYear = ordered.find(([, value]) => {
    cumulative += value.corrected

    return cumulative >= totalCorrected / 2
  })![0]
  const estimatedBirthYear = peakYear - 18

  return {
    peakYear,
    estimatedBirthYear,
    estimatedAge: referenceYear - estimatedBirthYear,
    birthDecade: Math.floor(estimatedBirthYear / 10) * 10,
    totalWeightedMinutes: totalRaw,
    years: ordered.map(([year, value]) => ({
      year,
      percent: (value.raw * 100) / totalRaw,
    })),
  }
}

export function getPersonalParity(
  history: Play[],
  minPercent: number,
  limit: number,
  referenceYear: number,
) {
  const plays = history.filter(
    (p) => Number.isFinite(p.durationMs) && p.durationMs >= 0,
  )
  const audioPlays = plays.filter((p) => p.mediaType === 'track')
  const tracks = musicGroups(audioPlays, minPercent, false)
  const albums = musicGroups(audioPlays, minPercent, true)
  const artists = groups(audioPlays, minPercent)
  const movies = groups(
    plays.filter((p) => p.mediaType === 'movie'),
    minPercent,
  )
  const shows = groups(
    plays.filter((p) => p.mediaType === 'episode'),
    minPercent,
  )
  const episodes = episodeGroups(shows, minPercent)
  const rankGroups = (items: Group[]) => {
    const ranked = rank(items, limit, (item) => ({
      key: item.key,
      durationMs: item.durationMs,
      count: item.count,
    }))

    return {
      duration: ranked.duration.map((g) => g.item),
      plays: ranked.plays.map((g) => g.item),
    }
  }
  const musicRank = (items: RankedMusic[]) =>
    rank(items, limit, (item) => ({
      key: item.key,
      durationMs: item.durationMs,
      count: item.plays,
    }))
  const oldestAlbum =
    albums
      .filter((a) => validYear(a.year, referenceYear))
      .sort(
        (a, b) =>
          a.year! - b.year! ||
          b.durationMs - a.durationMs ||
          b.plays - a.plays ||
          a.key.localeCompare(b.key),
      )
      .at(0) ?? null
  const completions = movies.flatMap((movie) => {
    const play = latestPlay(
      movie.plays,
      (p) =>
        p.percentComplete !== null &&
        Number.isFinite(p.percentComplete) &&
        p.percentComplete >= 0 &&
        p.percentComplete <= 100,
    )

    return play?.percentComplete == null ? [] : [play.percentComplete]
  })
  const pausePlays = movies.flatMap((movie) => movie.plays)
  const knownPauses = pausePlays.filter(
    (p) => p.pausedMs != null && Number.isFinite(p.pausedMs) && p.pausedMs >= 0,
  )
  const pauseCoverage =
    knownPauses.length === 0
      ? 'none'
      : knownPauses.length === pausePlays.length
        ? 'complete'
        : 'partial'
  const paused = movies
    .filter((movie) =>
      movie.plays.some(
        (p) =>
          p.pausedMs != null && Number.isFinite(p.pausedMs) && p.pausedMs >= 0,
      ),
    )
    .map((movie) => ({
      movie,
      pausedMs: movie.plays.reduce(
        (sum, p) =>
          sum +
          (p.pausedMs != null && Number.isFinite(p.pausedMs) && p.pausedMs >= 0
            ? p.pausedMs
            : 0),
        0,
      ),
    }))
    .sort(
      (a, b) =>
        b.pausedMs - a.pausedMs ||
        b.movie.durationMs - a.movie.durationMs ||
        a.movie.key.localeCompare(b.movie.key),
    )[0]
  const oldest = movies
    .filter((m) => validYear(m.item.year, referenceYear))
    .sort(
      (a, b) =>
        a.item.year! - b.item.year! ||
        b.durationMs - a.durationMs ||
        a.key.localeCompare(b.key),
    )[0]
  const longest = rank(episodes, 1, (e) => ({
    key: e.key,
    durationMs: e.durationMs,
    count: e.count,
  })).duration[0]
  const episode = longest && latestPlay(longest.plays, () => true)

  return {
    music: {
      uniqueTracks: tracks.filter((t) => t.plays > 0).length,
      tracks: musicRank(tracks),
      albums: musicRank(albums),
      artists: rankGroups(artists),
      oldestAlbum,
    },
    movies: {
      uniqueMovies: movies.filter((m) => m.count > 0).length,
      rankings: rankGroups(movies),
      averageCompletion: completions.length
        ? {
            percent:
              completions.reduce((a, b) => a + b, 0) / completions.length,
            titleCount: completions.length,
          }
        : null,
      mostPaused:
        paused && knownPauses.length
          ? { item: paused.movie.item, pausedMs: paused.pausedMs }
          : null,
      pauseCoverage,
      oldest: oldest?.item ?? null,
      nostalgia: nostalgia(movies, referenceYear),
    },
    shows: {
      uniqueShows: shows.filter((s) => s.count > 0).length,
      rankings: rankGroups(shows),
      longestEpisode:
        longest && episode
          ? {
              show: longest.item,
              title: episode.title,
              season: episode.seasonNumber,
              episode: episode.episodeNumber,
              durationMs: longest.durationMs,
              plays: longest.count,
            }
          : null,
      nostalgia: nostalgia(episodes, referenceYear),
    },
  }
}

export type PersonalParity = ReturnType<typeof getPersonalParity>
