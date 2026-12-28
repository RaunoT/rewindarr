import { Play, PlayMediaType } from '@/types/playHistory'
import {
  DurationQuery,
  Genres,
  HistoryPlay,
  ItemRow,
  Library,
  LibraryType,
  MediaStats,
  PlayPeriod,
  PlaysByTime,
  SourceUser,
  StatsSource,
  TopItems,
  TopItemsQuery,
  TopItemsSort,
  TopMediaItems,
  TopPeople,
  TopUsersQuery,
} from '@/types/statsSource'
import { countBy, groupBy, mapValues, orderBy, sumBy, uniqBy } from 'lodash'
import { addArtistPictures } from './artistPictures'
import getMediaAdditionalData, {
  GetSourceData,
  TmdbMediaType,
} from './getMediaAdditionalData'
import getSettings from './getSettings'
import { createHourAndDayReader } from './timeZone'
import { getTopGenres, MatchCandidate, WatchedTitle } from './topGenres'
import { getTopPeople as findTopPeople } from './topPeople'

export const PLAY_MEDIA_TYPES: PlayMediaType[] = ['movie', 'episode', 'track']

// The plays a library of each type has
export const LIBRARY_PLAY_TYPES: Record<LibraryType, PlayMediaType> = {
  movie: 'movie',
  show: 'episode',
  artist: 'track',
}

export const EMPTY_ROW: ItemRow = {
  title: '',
  year: null,
  total_plays: 0,
  total_duration: 0,
  users_watched: undefined,
  rating_key: 0,
  thumb: '',
  is_deleted: false,
  rating: null,
  tmdb_id: null,
  imdb_id: null,
  user_thumb: '',
  user: '',
  friendly_name: '',
  requests: 0,
  audio_plays_count: 0,
  movies_plays_count: 0,
  shows_plays_count: 0,
  user_id: 0,
  rank: 0,
}

// Plex's IDs are numbers in the source types, and Jellyfin's are hex strings,
// which are kept as they are. 0 stands for none, as in Tautulli's rows.
export function toSourceId(id: string | null | undefined): number | string {
  if (!id) {
    return 0
  }

  return /^\d+$/.test(id) ? Number(id) : id
}

// A user with no plays in the period. Only what a ranking row shows, as the row
// reaches the browser and the source's user also has their email.
export function toInactiveUserRow(user: SourceUser): ItemRow {
  return {
    ...EMPTY_ROW,
    user_id: toSourceId(String(user.user_id)),
    user: user.username,
    friendly_name: user.friendly_name,
    user_thumb: user.user_thumb,
  }
}

// A user the rankings can list
export type StatsUser = {
  identityId: string
  // The media server's ID for the user, which they sign in with
  userId: string
  username: string
  friendlyName: string
}

// What a statistics source gives the stats built from its plays
export type PlaysProvider = {
  // Every user's plays since `since` in the libraries, or in all of them
  getPlays: (since: string | Date, libraries?: Library[]) => Promise<Play[]>
  // The users a ranking can list
  getUsers: () => Promise<StatsUser[]>
  getMediaData: GetSourceData
}

export type PlayStats = Pick<
  StatsSource,
  | 'getTotalDuration'
  | 'getTopItems'
  | 'getPlayedCount'
  | 'getTopUsers'
  | 'getMediaStats'
  | 'getTopMediaItems'
  | 'getTopPeople'
  | 'getGenres'
  | 'getPlaysByTime'
  | 'getPlayItem'
  | 'getHistoryPlays'
>

type PlaysQuery = Omit<DurationQuery, 'since'> & {
  since: string | Date
}

type PlayFilter = {
  since: string | Date
  // Exclusive
  until?: string | Date
  mediaTypes?: PlayMediaType[]
  identityId?: string
  excludedIdentityIds?: string[]
}

// Narrows plays down to a window that starts at an exact time, and ends at one
// when asked, and to the media types and users asked for.
export function filterPlays(
  plays: Play[],
  {
    since,
    until,
    mediaTypes,
    identityId,
    excludedIdentityIds = [],
  }: PlayFilter,
): Play[] {
  const sinceTime = new Date(since).getTime()
  const untilTime = until === undefined ? Infinity : new Date(until).getTime()

  return plays.filter(
    (play) =>
      play.startedAt >= sinceTime &&
      play.startedAt < untilTime &&
      (!mediaTypes || mediaTypes.includes(play.mediaType)) &&
      (!identityId || play.identityId === identityId) &&
      !excludedIdentityIds.includes(play.identityId),
  )
}

export function getExcludedIdentityIds(
  users: StatsUser[],
  excludedUserIds: string[],
): string[] {
  return users
    .filter((user) => excludedUserIds.includes(user.userId))
    .map((user) => user.identityId)
}

// A session left open can log hours for a 20 minute episode, so a play never
// counts for more than the item's length, when that is known
export function capDuration(play: Play): Play {
  return play.lengthMs && play.durationMs > play.lengthMs
    ? { ...play, durationMs: play.lengthMs }
    : play
}

function getDuration(plays: Play[]): number {
  return Math.round(sumBy(plays, 'durationMs') / 1000)
}

// Without the item's length, only where a play stopped is known, and reopening
// an item at its end logs a play near 100% that lasted seconds. So without it,
// a play also needs this long.
export const MIN_PLAY_MS = 30 * 1000

// A play counts once its time reaches the settings' percent of the item's
// length. Without the length, the percent is where it stopped, and a play
// without one counts. Plays that don't count still add their watch time.
export function isCountedPlay(play: Play, minPercent: number): boolean {
  if (play.lengthMs) {
    return play.durationMs >= (play.lengthMs * minPercent) / 100
  }

  return (
    play.durationMs >= MIN_PLAY_MS &&
    (play.percentComplete === null || play.percentComplete >= minPercent)
  )
}

function getMinPlayPercent(): number {
  return getSettings().general.minPlayPercent
}

function getMediaId(play: Play): string | null {
  switch (play.mediaType) {
    case 'movie':
      return play.mediaId
    case 'episode':
      return play.showMediaId
    default:
      return null
  }
}

export function getRatingKey(play: Play): string | null {
  return play.mediaType === 'movie' ? play.ratingKey : play.grandparentRatingKey
}

function getTitleKey(play: Play): string {
  switch (play.mediaType) {
    case 'episode':
      return (play.showTitle || play.title).trim().toLowerCase()
    case 'track':
      return (play.artistName || play.title).trim().toLowerCase()
    default:
      return `${play.title.trim().toLowerCase()}|${play.year ?? ''}`
  }
}

// Plex gives an item a new rating key when it's re-added, and imported
// history has none, so plays group by the source's media id and otherwise by
// title, like Tautulli's top_movies, top_tv and top_music stats.
export function groupPlays<T extends Play>(plays: T[]): T[][] {
  const mediaIdsByTitle = new Map<string, string>()

  for (const play of plays) {
    const mediaId = getMediaId(play)
    const titleKey = getTitleKey(play)

    if (mediaId && !mediaIdsByTitle.has(titleKey)) {
      mediaIdsByTitle.set(titleKey, mediaId)
    }
  }

  return Object.values(
    groupBy(plays, (play) => {
      const titleKey = getTitleKey(play)

      return (
        getMediaId(play) ?? mediaIdsByTitle.get(titleKey) ?? `title:${titleKey}`
      )
    }),
  )
}

// Whether a play is of an item made from plays, matched by the media id or the
// title, the way the plays are grouped
export function isPlayOfItem(
  play: Play,
  item: Pick<ItemRow, 'media_id' | 'title' | 'year'>,
): boolean {
  const mediaId = getMediaId(play)

  if (item.media_id && mediaId) {
    return mediaId === item.media_id
  }

  const title = item.title.trim().toLowerCase()

  return (
    getTitleKey(play) ===
    (play.mediaType === 'movie' ? `${title}|${item.year ?? ''}` : title)
  )
}

// An item's plays that count and its watch time, as its row shows them
export function getItemTotals(
  plays: Play[],
  minPercent: number,
): Pick<ItemRow, 'total_plays' | 'total_duration'> {
  return {
    total_plays: plays.filter((play) => isCountedPlay(play, minPercent)).length,
    total_duration: getDuration(plays),
  }
}

// Episodes roll up into their show and tracks into their artist. The newest
// play with a rating key and a poster points at the current library item.
// Without one, the rating key matters more than the poster, as it's what the
// Plex link needs, and the poster can come from any play.
function toItemRow(plays: Play[], minPercent: number): ItemRow {
  const newestFirst = orderBy(plays, 'startedAt', 'desc')
  const play =
    newestFirst.find((play) => getRatingKey(play) && play.thumb) ??
    newestFirst.find(getRatingKey) ??
    newestFirst[0]
  const isMovie = play.mediaType === 'movie'
  const titleByType: Record<PlayMediaType, string | null> = {
    movie: play.title,
    episode: play.showTitle,
    track: play.artistName,
  }
  const ratingKey = toSourceId(getRatingKey(play))
  const countedPlays = plays.filter((play) => isCountedPlay(play, minPercent))

  return {
    ...EMPTY_ROW,
    title: titleByType[play.mediaType] || play.title,
    year: isMovie ? play.year : null,
    ...getItemTotals(plays, minPercent),
    users_watched: uniqBy(countedPlays, 'identityId').length,
    rating_key: ratingKey,
    grandparent_rating_key: ratingKey,
    thumb: play.thumb || newestFirst.find((play) => play.thumb)?.thumb || '',
    tmdb_id: isMovie ? play.tmdbId : null,
    imdb_id: isMovie ? play.imdbId : null,
    media_id: newestFirst.map(getMediaId).find(Boolean) ?? null,
  }
}

// An episode is told apart within its show by its numbers, and a track within
// its artist by its title, as their IDs change when they're re-added
function getKeyWithinItem(play: Play): string {
  if (
    play.mediaType === 'episode' &&
    play.seasonNumber !== null &&
    play.episodeNumber !== null
  ) {
    return `${play.seasonNumber}x${play.episodeNumber}`
  }

  return play.mediaType === 'movie' ? '' : play.title.trim().toLowerCase()
}

// How many different movies, episodes or tracks have a play that counts,
// grouped like the rankings' items
export function countPlayedTitles(plays: Play[], minPercent: number): number {
  const countedPlays = plays.filter((play) => isCountedPlay(play, minPercent))

  return sumBy(
    groupPlays(countedPlays),
    (group) => new Set(group.map(getKeyWithinItem)).size,
  )
}

const COMPARE_ITEMS: Record<TopItemsSort, (a: ItemRow, b: ItemRow) => number> =
  {
    duration: (a, b) => b.total_duration - a.total_duration,
    plays: (a, b) =>
      b.total_plays - a.total_plays || COMPARE_ITEMS.duration(a, b),
    users: (a, b) =>
      (b.users_watched ?? 0) - (a.users_watched ?? 0) ||
      COMPARE_ITEMS.plays(a, b),
  }

// Only the watch time ranks an item none of whose plays count
function rankItems(
  plays: Play[],
  count: number,
  minPercent: number,
  sortBy: TopItemsSort = 'duration',
): ItemRow[] {
  return groupPlays(plays)
    .map((group) => toItemRow(group, minPercent))
    .filter((item) => sortBy === 'duration' || item.total_plays > 0)
    .sort(COMPARE_ITEMS[sortBy])
    .slice(0, count)
}

// The stats every source builds from its plays, so they count the same way
export function createPlayStats(provider: PlaysProvider): PlayStats {
  // Excluded users are left out, unless the query is for one of them
  async function getPlays({
    since,
    until,
    userId,
    libraries,
  }: PlaysQuery): Promise<Play[]> {
    const excludedUsers = getSettings().general.excludedUsers
    const [plays, users] = await Promise.all([
      provider.getPlays(since, libraries),
      userId || excludedUsers.length ? provider.getUsers() : [],
    ])
    const identityId = users.find((user) => user.userId === userId)?.identityId

    if (userId && !identityId) {
      return []
    }

    // Without the users, the excluded users' plays can't be left out
    if (!userId && excludedUsers.length && !users.length) {
      return []
    }

    return filterPlays(plays, {
      since,
      until,
      identityId,
      // A user's own stats still show when they're excluded from the server's.
      excludedIdentityIds: userId
        ? []
        : getExcludedIdentityIds(users, excludedUsers),
    }).map(capDuration)
  }

  async function addAdditionalData(
    items: ItemRow[],
    mediaType: PlayMediaType,
  ): Promise<ItemRow[]> {
    if (!items.length) {
      return items
    }

    if (mediaType === 'track') {
      return addArtistPictures(items)
    }

    return getMediaAdditionalData(
      items,
      mediaType === 'movie' ? 'movie' : 'tv',
      provider.getMediaData,
    )
  }

  async function getTopItems(
    library: Library,
    { since, userId, sortBy, count }: TopItemsQuery,
  ): Promise<TopItems> {
    const mediaType = LIBRARY_PLAY_TYPES[library.section_type]
    const plays = await getPlays({
      since,
      userId,
      libraries: [library],
    })
    // The extra item only tells whether the ranking goes on.
    const topItems = rankItems(plays, count + 1, getMinPlayPercent(), sortBy)
    const items = topItems.slice(0, count).map((item) => ({
      ...item,
      // Don't show how many users watched the item on personal dashboard
      users_watched: userId ? undefined : item.users_watched,
    }))

    return {
      items: await addAdditionalData(items, mediaType),
      hasMore: topItems.length > count,
    }
  }

  async function getPlayedCount(
    library: Library,
    query: PlayPeriod & { userId: string },
  ): Promise<number> {
    const plays = await getPlays({ ...query, libraries: [library] })

    return countPlayedTitles(plays, getMinPlayPercent())
  }

  async function getTotalDuration(query: DurationQuery): Promise<number> {
    return getDuration(await getPlays(query))
  }

  async function getMediaStats(
    userId: string,
    libraries: Library[],
    period: PlayPeriod,
  ): Promise<MediaStats> {
    const plays = await getPlays({ ...period, userId, libraries })
    const minPercent = getMinPlayPercent()
    const mediaTypes = libraries.map(
      (library) => LIBRARY_PLAY_TYPES[library.section_type],
    )

    function getStats(mediaType: PlayMediaType) {
      const typePlays = plays.filter((play) => play.mediaType === mediaType)

      return {
        count: typePlays.filter((play) => isCountedPlay(play, minPercent))
          .length,
        duration: mediaTypes.includes(mediaType)
          ? getDuration(typePlays)
          : null,
      }
    }

    return {
      shows: getStats('episode'),
      movies: getStats('movie'),
      audio: getStats('track'),
    }
  }

  async function getTopMediaItems(
    userId: string,
    libraries: Library[],
    period: PlayPeriod,
  ): Promise<TopMediaItems> {
    const plays = await getPlays({ ...period, userId, libraries })
    const minPercent = getMinPlayPercent()

    function getTop(mediaType: PlayMediaType) {
      const items = rankItems(
        plays.filter((play) => play.mediaType === mediaType),
        5,
        minPercent,
      ).map((item) => ({ ...item, users_watched: undefined }))

      return addAdditionalData(items, mediaType)
    }

    const [shows, movies, audio] = await Promise.all([
      getTop('episode'),
      getTop('movie'),
      getTop('track'),
    ])

    return { shows, movies, audio }
  }

  async function getTopPeople(
    userId: string,
    libraries: Library[],
    period: PlayPeriod,
  ): Promise<TopPeople> {
    const plays = await getPlays({ ...period, userId, libraries })
    const minPercent = getMinPlayPercent()

    // A title only brings its cast and crew in once it has a play that
    // counts, or a few minutes of it would rank them
    function getTitles(mediaType: PlayMediaType) {
      return groupPlays(plays.filter((play) => play.mediaType === mediaType))
        .map((group) => toItemRow(group, minPercent))
        .filter((item) => item.total_plays > 0)
    }

    return findTopPeople(
      { movies: getTitles('movie'), shows: getTitles('episode') },
      provider.getMediaData,
    )
  }

  async function getGenres(
    userId: string,
    libraries: Library[],
    period: PlayPeriod,
    withMatch: boolean,
  ): Promise<Genres> {
    const [userPlays, serverPlays, users] = await Promise.all([
      getPlays({ ...period, userId, libraries }),
      withMatch ? getPlays({ ...period, libraries }) : [],
      withMatch ? provider.getUsers() : [],
    ])
    const identityId = userPlays[0]?.identityId

    if (!identityId) {
      return { movies: [], shows: [], match: null }
    }

    // An excluded user's own plays aren't among everyone's.
    const plays = uniqBy([...userPlays, ...serverPlays], 'id')
    const avatars = new Map(
      serverPlays
        .filter((play) => play.avatar)
        .map((play) => [play.identityId, play.avatar]),
    )
    const minPercent = getMinPlayPercent()

    // Each title once, with everyone's time on it
    function getTitles(
      mediaType: PlayMediaType,
      type: TmdbMediaType,
    ): WatchedTitle[] {
      return groupPlays(
        plays.filter((play) => play.mediaType === mediaType),
      ).map((group) => ({
        item: toItemRow(group, minPercent),
        type,
        durations: mapValues(groupBy(group, 'identityId'), getDuration),
      }))
    }

    const candidates: MatchCandidate[] = users
      .filter((user) => user.identityId !== identityId)
      .map((user) => ({
        identityId: user.identityId,
        userId: user.userId,
        name: user.friendlyName,
        image: avatars.get(user.identityId) || null,
      }))

    return getTopGenres(
      [...getTitles('movie', 'movie'), ...getTitles('episode', 'tv')],
      identityId,
      withMatch ? candidates : null,
      provider.getMediaData,
    )
  }

  async function getPlaysByTime(
    userId: string,
    libraries: Library[],
    period: PlayPeriod,
    timeZone?: string,
  ): Promise<PlaysByTime> {
    const plays = await getPlays({ ...period, userId, libraries })
    const minPercent = getMinPlayPercent()
    const readHourAndDay = createHourAndDayReader(timeZone)
    const hourly = Array<number>(24).fill(0)
    const daily = Array<number>(7).fill(0)

    for (const play of plays.filter((play) =>
      isCountedPlay(play, minPercent),
    )) {
      const { hour, day } = readHourAndDay(play.startedAt)

      hourly[hour]++
      daily[day]++
    }

    return { hourly, daily }
  }

  async function getTopUsers({
    since,
    until,
    libraries,
  }: TopUsersQuery): Promise<ItemRow[]> {
    const [plays, users] = await Promise.all([
      getPlays({ since, until, libraries }),
      provider.getUsers(),
    ])
    const usersByIdentity = new Map(
      users.map((user) => [user.identityId, user]),
    )
    const minPercent = getMinPlayPercent()

    return Object.entries(groupBy(plays, 'identityId'))
      .flatMap(([identityId, userPlays]) => {
        const user = usersByIdentity.get(identityId)

        if (!user) {
          return []
        }

        const countedPlays = userPlays.filter((play) =>
          isCountedPlay(play, minPercent),
        )
        const playsByType = countBy(countedPlays, 'mediaType')

        return [
          {
            ...EMPTY_ROW,
            user: user.username,
            friendly_name: user.friendlyName,
            user_thumb: userPlays.find((play) => play.avatar)?.avatar ?? '',
            user_id: toSourceId(user.userId),
            total_plays: countedPlays.length,
            total_duration: getDuration(userPlays),
            movies_plays_count: playsByType.movie ?? 0,
            shows_plays_count: playsByType.episode ?? 0,
            audio_plays_count: playsByType.track ?? 0,
          },
        ]
      })
      .sort((a, b) => b.total_duration - a.total_duration)
  }

  async function getPlayItem(
    play: Play,
    userId?: string,
    until?: string,
    libraries?: Library[],
  ): Promise<ItemRow> {
    const userPlays = userId
      ? (
          await getPlays({ since: new Date(0), until, userId, libraries })
        ).filter((other) => other.mediaType === play.mediaType)
      : []
    const plays = userPlays.some((other) => other.id === play.id)
      ? userPlays
      : [play, ...userPlays]
    const itemPlays = groupPlays(plays).find((group) =>
      group.some((other) => other.id === play.id),
    ) ?? [play]
    const [item] = await addAdditionalData(
      [
        {
          ...toItemRow(itemPlays, getMinPlayPercent()),
          users_watched: undefined,
        },
      ],
      play.mediaType,
    )

    return item
  }

  async function getHistoryPlays(query: DurationQuery): Promise<HistoryPlay[]> {
    const [plays, users] = await Promise.all([
      getPlays(query),
      provider.getUsers(),
    ])
    const usersByIdentity = new Map(
      users.map((user) => [user.identityId, user]),
    )

    return orderBy(plays, 'startedAt', 'desc').map((play) => {
      const user = usersByIdentity.get(play.identityId)

      return {
        ...play,
        userId: user?.userId ?? '',
        userName: user?.friendlyName ?? '',
      }
    })
  }

  return {
    getTotalDuration,
    getTopItems,
    getPlayedCount,
    getTopUsers,
    getMediaStats,
    getTopMediaItems,
    getTopPeople,
    getGenres,
    getPlaysByTime,
    getPlayItem,
    getHistoryPlays,
  }
}
