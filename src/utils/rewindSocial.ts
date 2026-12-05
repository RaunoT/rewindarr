import { PlayMediaType } from '@/types/playHistory'
import { HistoryPlay } from '@/types/statsSource'
import { groupBy, orderBy, sumBy, uniqBy } from 'lodash'
import { getMediaUserIds, SeerrRequestItem } from './fetchSeerr'
import { normalizeJellyfinId } from './mediaServer'
import { getRatingKey, groupPlays, isCountedPlay } from './playStats'

// A movie or show the social stories single out, with the plays they count
export type TitleStat = {
  // What its card is made from. Like the stats' rows, the newest play with a
  // rating key and a poster points at the current library item.
  play: HistoryPlay
  // The plays that count
  plays: number
  // In seconds
  duration: number
  // Who has a play that counts
  users: number
}

export type OnlyYou = {
  // The titles the user watched that nobody else did
  count: number
  // Of the titles the user watched, from 0 to 1
  share: number
  // The one the user spent the most time on
  top: TitleStat
}

export type RequestsReach = {
  // Other people who watched any of them
  users: number
  // The user's requests that someone else watched
  requests: number
  // Everyone else's time on them, in seconds
  duration: number
  // The request the most other people watched
  top: TitleStat
  // Whether the user has a play of it that counts
  isTopWatched: boolean
}

export type RequestsWatched = {
  // The user's requests that are in the media server
  added: number
  // Of them, the ones the user has a play of that counts
  watched: number
}

export type ServerYear = {
  // Everyone's time, in seconds
  duration: number
  // Who has a play that counts
  users: number
  // The user's part of the time, from 0 to 1
  share: number
  // Null without a play of one that counts
  movie: TitleStat | null
  show: TitleStat | null
}

// What the requests can ask for, by Seerr's media type
const REQUEST_PLAY_TYPES: Record<string, PlayMediaType> = {
  movie: 'movie',
  tv: 'episode',
}
// Seerr's status for a declined request, which brought nothing
const DECLINED_STATUS = 3
// And for one whose title came to the media server
const COMPLETED_STATUS = 5
// Seerr's statuses for a title that's in the media server, partly or fully
const PRESENT_MEDIA_STATUSES = [4, 5]
// And for one that came to it: there, or deleted since
const ADDED_MEDIA_STATUSES = [...PRESENT_MEDIA_STATUSES, 7]

function getDuration(plays: HistoryPlay[]): number {
  return Math.round(sumBy(plays, 'durationMs') / 1000)
}

function sumUp(plays: HistoryPlay[], minPercent: number): TitleStat {
  const newestFirst = orderBy(plays, 'startedAt', 'desc')
  const countedPlays = plays.filter((play) => isCountedPlay(play, minPercent))

  return {
    play:
      newestFirst.find((play) => getRatingKey(play) && play.thumb) ??
      newestFirst.find(getRatingKey) ??
      newestFirst[0],
    plays: countedPlays.length,
    duration: getDuration(plays),
    users: uniqBy(countedPlays, 'identityId').length,
  }
}

// The most watched first: by people, then by plays and watch time
function rankTitles(titles: TitleStat[]): TitleStat[] {
  return orderBy(
    titles,
    ['users', 'plays', 'duration'],
    ['desc', 'desc', 'desc'],
  )
}

// Each movie and each show with its plays. Music is left out, as the stories
// are about what people watched.
function getTitles(plays: HistoryPlay[]): HistoryPlay[][] {
  return ['movie', 'episode'].flatMap((mediaType) =>
    groupPlays(plays.filter((play) => play.mediaType === mediaType)),
  )
}

// The movies and shows the user watched that nobody else did, from everyone's
// plays. Null without any, or when nobody else watched anything, as then
// every title would be the user's alone.
export function getOnlyYou(
  plays: HistoryPlay[],
  userId: string,
  minPercent: number,
): OnlyYou | null {
  const isOwn = (play: HistoryPlay) => play.userId === userId
  const isCounted = (play: HistoryPlay) => isCountedPlay(play, minPercent)
  const titles = getTitles(plays)
  const watched = titles.filter((title) =>
    title.some((play) => isOwn(play) && isCounted(play)),
  )
  const onlyYou = watched.filter((title) =>
    title.every((play) => isOwn(play) || !isCounted(play)),
  )
  const hasOthers = titles.some((title) =>
    title.some((play) => !isOwn(play) && isCounted(play)),
  )

  if (!hasOthers || !onlyYou.length) {
    return null
  }

  const [top] = orderBy(
    onlyYou.map((title) => sumUp(title.filter(isOwn), minPercent)),
    ['duration', 'plays'],
    ['desc', 'desc'],
  )

  return { count: onlyYou.length, share: onlyYou.length / watched.length, top }
}

// Plex's rating keys and Jellyfin's IDs of one version, 4K or not, which
// can't clash
function getVersionKeys(
  media: SeerrRequestItem['media'],
  is4k: boolean,
): string[] {
  const keys = is4k
    ? [media?.ratingKey4k, media?.jellyfinMediaId4k]
    : [media?.ratingKey, media?.jellyfinMediaId]

  return keys
    .filter((key) => !!key)
    .map((key) => normalizeJellyfinId(String(key)))
}

// The status and media server IDs of the version asked for, 4K or not, and
// the other copy's IDs. When one server holds both versions, Seerr can keep a
// 4K copy's ID in the other's fields, so a 4K copy that's there without IDs
// of its own takes the other's.
function getRequestedMedia(request: SeerrRequestItem) {
  const media = request.media
  const is4k = !!request.is4k
  const status = is4k ? media?.status4k : media?.status
  const ownKeys = getVersionKeys(media, is4k)
  const otherKeys = getVersionKeys(media, !is4k)
  const keys =
    !ownKeys.length && is4k && PRESENT_MEDIA_STATUSES.includes(status ?? 0)
      ? otherKeys
      : ownKeys

  return {
    status,
    keys,
    otherKeys: otherKeys.filter((key) => !keys.includes(key)),
  }
}

// Seerr knows a title's ID in the media server while it's there, and its TMDB
// ID. Plex gives an item a new rating key when it's re-added, which Seerr
// doesn't learn, so a movie also matches by its TMDB ID. That can't tell a 4K
// copy from the other, so the other copy's plays are left out when Seerr knows
// its ID. Tautulli's plays carry no TMDB ID, and Tracearr's episodes carry
// their own, so only movies match by it. IDs are compared as strings.
type PlayIndex = {
  byKey: Map<string, HistoryPlay[]>
  byMovieTmdb: Map<number, HistoryPlay[]>
}

function addToIndex<K>(map: Map<K, HistoryPlay[]>, key: K, play: HistoryPlay) {
  const list = map.get(key)

  if (list) {
    list.push(play)
  } else {
    map.set(key, [play])
  }
}

function indexPlays(plays: HistoryPlay[]): PlayIndex {
  const byKey = new Map<string, HistoryPlay[]>()
  const byMovieTmdb = new Map<number, HistoryPlay[]>()

  for (const play of plays) {
    if (play.mediaType !== 'movie' && play.mediaType !== 'episode') {
      continue
    }

    const ratingKey = getRatingKey(play)

    if (ratingKey) {
      addToIndex(
        byKey,
        `${play.mediaType}|${normalizeJellyfinId(ratingKey)}`,
        play,
      )
    }

    if (play.mediaType === 'movie' && play.tmdbId) {
      addToIndex(byMovieTmdb, play.tmdbId, play)
    }
  }

  return { byKey, byMovieTmdb }
}

function findRequestPlays(
  index: PlayIndex,
  request: SeerrRequestItem,
): HistoryPlay[] {
  const mediaType = REQUEST_PLAY_TYPES[request.type]

  if (!mediaType) {
    return []
  }

  const { keys, otherKeys } = getRequestedMedia(request)
  // A play can carry more than one of the request's IDs
  const matches = new Set<HistoryPlay>()

  for (const key of keys) {
    for (const play of index.byKey.get(`${mediaType}|${key}`) ?? []) {
      matches.add(play)
    }
  }

  const tmdbId = request.media?.tmdbId

  if (mediaType === 'movie' && tmdbId) {
    for (const play of index.byMovieTmdb.get(tmdbId) ?? []) {
      const ratingKey = getRatingKey(play)

      if (!ratingKey || !otherKeys.includes(normalizeJellyfinId(ratingKey))) {
        matches.add(play)
      }
    }
  }

  return [...matches]
}

// A request for a show's new seasons didn't bring the ones it already had
function isRequestedSeason(
  request: SeerrRequestItem,
  play: HistoryPlay,
): boolean {
  const seasons = request.seasons?.map((season) => season.seasonNumber) ?? []

  return (
    !seasons.length ||
    play.seasonNumber === null ||
    seasons.includes(play.seasonNumber)
  )
}

// Who else watched what the user asked for in Seerr, once they'd asked for
// it. Null when nobody else watched any of it.
export function getRequestsReach(
  requests: SeerrRequestItem[],
  plays: HistoryPlay[],
  userId: string,
  minPercent: number,
): RequestsReach | null {
  const playIndex = indexPlays(plays)
  const reached = requests
    .filter(
      (request) =>
        Object.hasOwn(REQUEST_PLAY_TYPES, request.type) &&
        request.status !== DECLINED_STATUS &&
        getMediaUserIds(request.requestedBy).includes(userId),
    )
    .flatMap((request) => {
      const requestedAt = new Date(request.createdAt).getTime()
      // Each play is matched on its own, as two shows with one name share a
      // title in the stats
      const requestedPlays = findRequestPlays(playIndex, request).filter(
        (play) => isRequestedSeason(request, play),
      )
      const othersPlays = requestedPlays.filter(
        (play) => play.userId !== userId && play.startedAt >= requestedAt,
      )
      const title = othersPlays.length ? sumUp(othersPlays, minPercent) : null
      // At any time, as the user may have watched it before asking for it
      const isWatched = requestedPlays.some(
        (play) => play.userId === userId && isCountedPlay(play, minPercent),
      )

      return title?.users ? [{ title, plays: othersPlays, isWatched }] : []
    })

  if (!reached.length) {
    return null
  }

  // A title asked for twice counts its plays once
  const reachedPlays = uniqBy(
    reached.flatMap(({ plays }) => plays),
    'id',
  )
  const total = sumUp(reachedPlays, minPercent)
  const top = rankTitles(reached.map(({ title }) => title))[0]

  return {
    users: total.users,
    requests: reached.length,
    duration: total.duration,
    top,
    isTopWatched: reached.some(
      ({ title, isWatched }) => title === top && isWatched,
    ),
  }
}

// How many of the user's requests they watched themselves, out of those that
// came to the media server. A show counts with a play of any requested
// season. Seerr forgets a deleted title's media server ID, so it's left out
// unless it's a movie and the source's plays carry TMDB IDs to match it by.
// Null without any.
export function getRequestsWatched(
  requests: SeerrRequestItem[],
  plays: HistoryPlay[],
  userId: string,
  minPercent: number,
  hasPlayTmdbIds: boolean,
): RequestsWatched | null {
  const added = requests.filter((request) => {
    const media = getRequestedMedia(request)

    return (
      Object.hasOwn(REQUEST_PLAY_TYPES, request.type) &&
      request.status !== DECLINED_STATUS &&
      (request.status === COMPLETED_STATUS ||
        ADDED_MEDIA_STATUSES.includes(media.status ?? 0)) &&
      (media.keys.length > 0 ||
        (request.type === 'movie' &&
          !!request.media?.tmdbId &&
          hasPlayTmdbIds)) &&
      getMediaUserIds(request.requestedBy).includes(userId)
    )
  })

  if (!added.length) {
    return null
  }

  const ownPlayIndex = indexPlays(
    plays.filter(
      (play) => play.userId === userId && isCountedPlay(play, minPercent),
    ),
  )
  const watched = added.filter((request) =>
    findRequestPlays(ownPlayIndex, request).some((play) =>
      isRequestedSeason(request, play),
    ),
  )

  return { added: added.length, watched: watched.length }
}

// Everyone's year together, with the most watched movie and show. Null when
// nobody else played anything, as it would only repeat the user's own year.
export function getServerYear(
  plays: HistoryPlay[],
  userId: string,
  minPercent: number,
): ServerYear | null {
  const countedPlays = plays.filter((play) => isCountedPlay(play, minPercent))

  if (!countedPlays.some((play) => play.userId !== userId)) {
    return null
  }

  const duration = getDuration(plays)

  function getTop(mediaType: PlayMediaType): TitleStat | null {
    const [top] = rankTitles(
      groupPlays(plays.filter((play) => play.mediaType === mediaType))
        .map((title) => sumUp(title, minPercent))
        .filter((title) => title.plays > 0),
    )

    return top ?? null
  }

  return {
    duration,
    users: uniqBy(countedPlays, 'identityId').length,
    share: duration
      ? getDuration(plays.filter((play) => play.userId === userId)) / duration
      : 0,
    movie: getTop('movie'),
    show: getTop('episode'),
  }
}

// Extended rankings keep all durations in milliseconds until rows are made.
export type RankedTitle = {
  play: HistoryPlay
  key: string
  durationMs: number
  plays: number
  users: number
}

export function getSocialRankings(plays: HistoryPlay[], minPercent: number) {
  const valid = plays.filter(
    (play) => Number.isFinite(play.durationMs) && play.durationMs >= 0,
  )
  const duration = (items: HistoryPlay[]) => sumBy(items, 'durationMs')
  const rank = (mediaType: PlayMediaType) => {
    const groups = groupPlays(
      valid.filter((play) => play.mediaType === mediaType),
    )

    return groups
      .map((group): RankedTitle => {
        const title = sumUp(group, minPercent)
        const key = String(
          title.play.mediaType === 'movie'
            ? title.play.mediaId || title.play.ratingKey || title.play.title
            : title.play.mediaType === 'episode'
              ? title.play.showMediaId ||
                title.play.grandparentRatingKey ||
                title.play.showTitle ||
                title.play.title
              : title.play.grandparentRatingKey ||
                title.play.artistName ||
                title.play.title,
        ).toLowerCase()

        return {
          play: title.play,
          key,
          durationMs: duration(group),
          plays: title.plays,
          users: title.users,
        }
      })
      .filter((title) => title.plays > 0)
  }

  return {
    moviesMs: duration(valid.filter((play) => play.mediaType === 'movie')),
    showsMs: duration(valid.filter((play) => play.mediaType === 'episode')),
    musicMs: duration(valid.filter((play) => play.mediaType === 'track')),
    movies: rank('movie'),
    shows: rank('episode'),
    artists: rank('track'),
  }
}

export function sortSocialTitles(
  titles: RankedTitle[],
  by: 'duration' | 'plays',
): RankedTitle[] {
  return [...titles].sort(
    (a, b) =>
      (by === 'duration'
        ? b.durationMs - a.durationMs || b.plays - a.plays
        : b.plays - a.plays || b.durationMs - a.durationMs) ||
      a.key.localeCompare(b.key),
  )
}

export function getShowBuddy(
  plays: HistoryPlay[],
  userId: string,
  minPercent: number,
) {
  const shows = groupPlays(
    plays.filter(
      (play) =>
        play.mediaType === 'episode' &&
        Number.isFinite(play.durationMs) &&
        play.durationMs >= 0,
    ),
  )
  const ownShows = shows
    .map((group) => {
      const own = group.filter((play) => String(play.userId) === String(userId))

      if (!own.some((play) => isCountedPlay(play, minPercent))) return null

      const title = sumUp(own, minPercent)

      return {
        group,
        title,
        ms: sumBy(own, 'durationMs'),
        key: String(
          title.play.showMediaId ||
            title.play.grandparentRatingKey ||
            title.play.showTitle ||
            title.play.title,
        ).toLowerCase(),
      }
    })
    .filter((show) => show !== null)
    .sort(
      (a, b) =>
        b.ms - a.ms ||
        b.title.plays - a.title.plays ||
        a.key.localeCompare(b.key),
    )
  const show = ownShows[0]

  if (!show) return null

  const viewers = Object.values(
    groupBy(
      show.group.filter((play) => play.userId),
      (play) => String(play.userId),
    ),
  )
    .map((viewer) => ({
      id: String(viewer[0].userId),
      name: viewer[0].userName,
      ms: sumBy(viewer, 'durationMs'),
    }))
    .sort((a, b) => b.ms - a.ms || a.id.localeCompare(b.id))
  const index = viewers.findIndex((viewer) => viewer.id === String(userId))
  const buddy = index > 0 ? viewers[index - 1] : viewers[index + 1]

  if (index < 0 || !buddy?.name) return null

  return {
    play: show.title.play,
    name: buddy.name,
    ownMs: viewers[index].ms,
    buddyMs: buddy.ms,
    combinedMs: viewers[index].ms + buddy.ms,
  }
}
