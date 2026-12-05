import HistoryReading from '@/components/HistoryReading'
import { authOptions } from '@/lib/auth'
import {
  RewindPeriod,
  RewindTotals,
  RewindUser,
  TopTrack,
  UserRewind,
} from '@/types/rewind'
import { SocialItem } from '@/types/rewindSocial'
import { ItemRow, Library, TopPerson } from '@/types/statsSource'
import { TitleCard } from '@/types/titleMoments'
import { PLAY_LIBRARY_TYPES, TIME_ZONE_COOKIE_NAME } from '@/utils/constants'
import { enrichRewindAlbumYears } from '@/utils/enrichRewindAlbumYears'
import {
  formatMonthYear,
  formatTimeSince,
  secondsToTime,
} from '@/utils/formatting'
import {
  getArtistTopTracks,
  getGenres,
  getPlaybackHabits,
  getRequestsTotals,
  getTopMediaItems,
  getTopMediaStats,
  getTopPeople,
  getTopTrack,
  getUserTotalDuration,
  getUsersDurationByType,
  getlibrariesTotalSize,
} from '@/utils/getRewind'
import getRewindSocial from '@/utils/getRewindSocial'
import getSettings from '@/utils/getSettings'
import getUsersTop from '@/utils/getUsersTop'
import {
  canViewFeature,
  getAverage,
  getAverageShares,
  getDifference,
  getOwnOnlyUserId,
  getViewer,
} from '@/utils/helpers'
import {
  PreviewItem,
  getPreviewUrl,
  toSongItem,
  toSoundtrackItem,
  warmPreviews,
} from '@/utils/musicPreview'
import { getPlexThemeUrl, getPlexTrackUrl } from '@/utils/plexAudio'
import { toPublicSettings } from '@/utils/publicSettings'
import { getRewindMoments } from '@/utils/rewindMoments'
import { getMusicUrl, getThemeSongUrl } from '@/utils/rewindMusic'
import { getPersonalParity } from '@/utils/rewindParity'
import {
  getLatestEditionYear,
  getRewindPeriod,
  parseEditionYear,
} from '@/utils/rewindPeriod'
import {
  getPersonality,
  getPersonalitySignals,
  getPlaySignals,
} from '@/utils/rewindPersonality'
import { canOpenRewindShare, isRewindShareKey } from '@/utils/rewindShare'
import { getTopPercent } from '@/utils/rewindTotal'
import { getRewindUserName } from '@/utils/rewindUser'
import {
  getActiveUsers,
  getHistoryProgress,
  getHistoryStatus,
  getLibraries,
  getMediaServer,
  getStatsSource,
  getUsers,
} from '@/utils/statsSource'
import { toDateKey, toTimeZone } from '@/utils/timeZone'
import { getTitleMoments, getTopHeadlines } from '@/utils/titleMoments'
import { getYearOverYear } from '@/utils/yearOverYear'
import { sumBy } from 'lodash'
import { Metadata } from 'next'
import { getServerSession } from 'next-auth'
import { getLocale, getTranslations } from 'next-intl/server'
import { cookies } from 'next/headers'
import { notFound } from 'next/navigation'
import { Suspense } from 'react'
import RewindStories, {
  RewindData,
  RewindThemes,
} from './_components/RewindStories'
import Loading from './loading'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Rewind')

  return {
    title: t('title'),
  }
}

async function RewindContent({
  userId,
  shareKey,
  year,
}: {
  userId?: string
  shareKey?: string
  year?: string
}) {
  const session = await getServerSession(authOptions)
  const settings = getSettings()
  // A user's shared link opens their Rewind for anyone, signed in or not,
  // unless the links ask to sign in
  const isShared =
    isRewindShareKey(settings, userId, shareKey) &&
    canOpenRewindShare(settings, !!session)

  if (!isShared && !canViewFeature(settings, 'rewind', getViewer(session))) {
    return notFound()
  }

  let user: RewindUser | undefined

  // Only admins can open another user's rewind, or a link the admin shared
  if ((session?.user.isAdmin || isShared) && userId) {
    const users = await getActiveUsers(settings)
    const queriedUser = users.find((u) => String(u.user_id) === userId)

    if (queriedUser) {
      user = {
        image: queriedUser.thumb,
        name: getRewindUserName(queriedUser),
        id: userId,
        isAdmin: false,
      }
    } else if (isShared) {
      // Not whoever happens to be signed in
      return notFound()
    }
  }

  if (!user && session?.user) {
    user = {
      id: session.user.id,
      name: await getOwnName(session.user.id, session.user.name ?? ''),
      image: session.user.image,
      isAdmin: session.user.isAdmin,
    }
  }

  if (!user) {
    return notFound()
  }

  const timeZone = toTimeZone(
    (await cookies()).get(TIME_ZONE_COOKIE_NAME)?.value,
  )
  const period = getRewindPeriod(settings, {
    year: parseEditionYear(year, getLatestEditionYear(settings, timeZone)),
    timeZone,
  })
  // The user's own, as a shared Rewind opens without anyone signed in. An
  // admin's stay their own, as the years they pick from are read from them.
  const libraries = await getLibraries(
    true,
    session?.user.isAdmin && !isShared ? undefined : { userId: user.id },
  )
  const progress = await getHistoryProgress(period.since, libraries)

  if (progress) {
    return <HistoryReading progress={progress} isInCard />
  }

  // Ranked once, for both the users' top and the average user
  const viewersRequest = getStatsSource(settings).getTopUsers({
    since: period.since,
    until: period.until,
    libraries,
  })
  // Not waited for, so the welcome shows while they're read. The rest reads
  // the totals too, instead of reading them again.
  const totals = getTotals(user.id, libraries, period, viewersRequest)
  const rewind = getRewind(user, libraries, period, timeZone, {
    viewersRequest,
    totals,
    isShared,
    // A shared Rewind leaves them out as it would for the user, whoever
    // opens it
    isOthersHidden:
      isShared && !session?.user.isAdmin
        ? settings.dashboard.isOwnOnly
        : !!getOwnOnlyUserId(settings, 'dashboard', session),
  })

  return (
    <RewindStories
      user={user}
      period={period}
      settings={toPublicSettings(settings)}
      track={getMusicUrl(settings)}
      totals={totals}
      rewind={rewind}
    />
  )
}

// As the user picker names them. Excluded users are looked up too, as they
// still see their own Rewind, and the account's name stands in when the source
// can't be read.
async function getOwnName(userId: string, accountName: string) {
  try {
    const users = await getUsers()

    return getRewindUserName(
      users.find((u) => String(u.user_id) === userId),
      accountName,
    )
  } catch (error) {
    console.error("[REWIND] - Error reading the user's name!", error)

    return accountName
  }
}

// The total story's, which only need the plays, so they're in long before the
// rest
async function getTotals(
  userId: string,
  libraries: Library[],
  period: RewindPeriod,
  viewersRequest: Promise<ItemRow[] | null>,
): Promise<RewindTotals> {
  const settings = getSettings()
  const [t, userTotalDuration, topMediaStats, usersDurationByType, viewers] =
    await Promise.all([
      getTranslations(),
      getUserTotalDuration(userId, libraries, period),
      getTopMediaStats(userId, libraries, period),
      getUsersDurationByType(libraries, period),
      viewersRequest,
    ])
  const isUserExcluded = settings.general.excludedUsers.includes(userId)
  // The server's totals leave excluded users out, so an excluded user's own
  // time is added back, here and in the average split by type
  const isUserAddedBack = isUserExcluded && userTotalDuration > 0
  // From the ranked users' own time, so plays nobody can be matched to aren't
  // spread over the users who can
  const averageDuration =
    viewers &&
    getAverage(
      sumBy(viewers, 'total_duration') +
        (isUserAddedBack ? userTotalDuration : 0),
      viewers.length + (isUserAddedBack ? 1 : 0),
    )
  // Each user's own split, so heavy users don't outweigh the rest
  const averageShares =
    usersDurationByType &&
    getAverageShares(
      [
        ...usersDurationByType.values(),
        ...(isUserAddedBack
          ? [
              {
                shows: topMediaStats.shows.durationValue ?? 0,
                movies: topMediaStats.movies.durationValue ?? 0,
                audio: topMediaStats.audio.durationValue ?? 0,
              },
            ]
          : []),
      ],
      ['shows', 'movies', 'audio'],
    )

  return {
    duration: {
      user: secondsToTime(userTotalDuration, t),
      average: averageDuration
        ? {
            duration: secondsToTime(averageDuration, t),
            difference: getDifference(userTotalDuration, averageDuration),
          }
        : null,
      topPercent: viewers && getTopPercent(viewers, userId, userTotalDuration),
    },
    shows: {
      count: topMediaStats.shows.count,
      duration: topMediaStats.shows.duration,
      duration_value: topMediaStats.shows.durationValue,
      average_share: averageShares?.shows ?? null,
      percentage: topMediaStats.shows.percentage,
    },
    movies: {
      count: topMediaStats.movies.count,
      duration: topMediaStats.movies.duration,
      duration_value: topMediaStats.movies.durationValue,
      average_share: averageShares?.movies ?? null,
      percentage: topMediaStats.movies.percentage,
    },
    audio: {
      count: topMediaStats.audio.count,
      duration: topMediaStats.audio.duration,
      duration_value: topMediaStats.audio.durationValue,
      average_share: averageShares?.audio ?? null,
      percentage: topMediaStats.audio.percentage,
    },
  }
}

type SharedRequests = {
  viewersRequest: Promise<ItemRow[] | null>
  totals: Promise<RewindTotals>
  isShared: boolean
  // The viewer sees only their own stats on the dashboard, so the stories
  // that name other users are left out too
  isOthersHidden: boolean
}

// What the stories after the total show, with the totals
async function getRewind(
  user: RewindUser,
  libraries: Library[],
  period: RewindPeriod,
  timeZone: string | undefined,
  {
    viewersRequest,
    totals: totalsRequest,
    isOthersHidden,
    isShared,
  }: SharedRequests,
): Promise<RewindData> {
  const settings = getSettings()
  const { since, until } = period
  // Read once, for every stat from the user's own plays
  const userPlaysRequest = getStatsSource(settings).getHistoryPlays({
    since,
    until,
    userId: user.id,
    libraries,
  })
  const [
    locale,
    totals,
    topMediaItems,
    librariesTotalSize,
    mediaServer,
    usersTop,
    habits,
    firstPlay,
    people,
    genres,
    topTrack,
    social,
    moments,
  ] = await Promise.all([
    getLocale(),
    totalsRequest,
    getTopMediaItems(user.id, libraries, period),
    getlibrariesTotalSize(libraries),
    getMediaServer(),
    isOthersHidden
      ? null
      : viewersRequest.then((users) =>
          getUsersTop(user.id, since, { users, until }),
        ),
    getPlaybackHabits(user.id, libraries, period, timeZone),
    // A user who joined after an edition has no first play in it
    getStatsSource(settings)
      .getFirstPlay(user.id)
      .then((play) =>
        play && (!until || Date.parse(play.date) < Date.parse(until))
          ? play
          : null,
      ),
    getTopPeople(user.id, libraries, period),
    getGenres(user.id, libraries, period, !isOthersHidden),
    getTopTrack(user.id, libraries, period),
    viewersRequest.then((users) =>
      getRewindSocial(user.id, libraries, period, {
        isOthersHidden: isOthersHidden || isShared,
        users,
        limit: settings.rewind.rankingLimit,
      }),
    ),
    userPlaysRequest.then((plays) =>
      getRewindMoments(plays, {
        since,
        // The chart stops at the edition's last month
        until: until ? Math.min(Date.now(), Date.parse(until) - 1) : undefined,
        minPlayPercent: settings.general.minPlayPercent,
        timeZone,
        getPlayItem: (play) => getStatsSource(settings).getPlayItem(play),
      }),
    ),
  ])
  // The card for the first play needs its poster and ratings looked up. Its
  // all-time watch time and plays, up to an edition's end, wait for the whole
  // history to be read.
  const history = await getHistoryStatus()
  const hasFirstPlayTotals = history.isComplete
  const firstPlayItem = firstPlay?.play
    ? await getStatsSource(settings).getPlayItem(
        firstPlay.play,
        hasFirstPlayTotals ? user.id : undefined,
        until,
        libraries,
      )
    : null
  // The viewer's plays in the period, and all of them up to its end once the
  // whole history has been read, for what was new to them and what they never
  // finished
  const [plays, allPlays] = await Promise.all([
    userPlaysRequest,
    hasFirstPlayTotals
      ? getStatsSource(settings).getHistoryPlays({
          since: new Date(0).toISOString(),
          until,
          userId: user.id,
          libraries,
        })
      : null,
  ])
  const titleMoments = await getTitleMoments(
    plays,
    allPlays,
    until,
    getTopHeadlines(topMediaItems, settings.rewind.hiddenStories, !!topTrack),
  )
  const yearOverYear = await getYearOverYear(allPlays, period, timeZone, {
    shows: topMediaItems.shows[0],
    movies: topMediaItems.movies[0],
  })
  const referenceYear =
    period.year ??
    Number((period.today ?? toDateKey(Date.now(), timeZone)).slice(0, 4))
  const parityPlays =
    !history.reread &&
    !settings.rewind.hiddenStories.includes('audio_oldest_album')
      ? await enrichRewindAlbumYears(plays, settings)
      : plays
  const parity = getPersonalParity(
    parityPlays,
    settings.general.minPlayPercent,
    settings.rewind.rankingLimit,
    referenceYear,
  )

  if (history.reread) {
    parity.music.albums = { duration: [], plays: [] }
    parity.music.oldestAlbum = null
    parity.movies.mostPaused = null
  }

  const userRewind: UserRewind = {
    parity,
    duration: totals.duration,
    usersTop: usersTop?.items ?? null,
    shows: { top: topMediaItems.shows, ...totals.shows },
    movies: { top: topMediaItems.movies, ...totals.movies },
    people,
    genres,
    audio: { top: topMediaItems.audio, ...totals.audio, topTrack },
    titleMoments,
    yearOverYear,
    habits: habits,
    firstPlay: firstPlay && {
      date: formatMonthYear(firstPlay.date, locale, 'long'),
      timeSince: formatTimeSince(firstPlay.date, locale),
      title: firstPlay.title,
      item:
        firstPlay.play && firstPlayItem
          ? {
              data: firstPlayItem,
              type: PLAY_LIBRARY_TYPES[firstPlay.play.mediaType],
              hasTotals: hasFirstPlayTotals,
            }
          : null,
    },
    moments,
    libraries: libraries,
    libraries_total_size: librariesTotalSize.size,
    libraries_size_is_partial: librariesTotalSize.isPartial,
    media_server: mediaServer,
    social,
    user: user,
    period,
  }
  const asOf = Math.min(Date.now(), until ? Date.parse(until) : Infinity)
  const personalityYear =
    period.year ??
    Number(
      toDateKey(
        until ? Math.min(Date.now(), Date.parse(until) - 1) : Date.now(),
        timeZone,
      ).slice(0, 4),
    )

  // Read from the stats above, once they're all in
  userRewind.personality = getPersonality(
    getPersonalitySignals(
      userRewind,
      getPlaySignals(plays, settings.general.minPlayPercent, asOf),
    ),
    personalityYear,
  )

  const isSeerrActive =
    settings.connection.seerrUrl && settings.connection.seerrApiKey

  if (isSeerrActive) {
    const requestTotals = await getRequestsTotals(user.id, period, plays)

    userRewind.requests = requestTotals
  }

  const { isThemeMusicActive } = settings.rewind
  const previewItems: PreviewItem[] = []
  // What stands in for music the media server can't play: a preview of a
  // title's soundtrack, or of a song
  const getPreview = (item: PreviewItem | null) => {
    if (!item) {
      return null
    }

    previewItems.push(item)

    return getPreviewUrl(item)
  }
  // From the library first, then Plex's own theme songs
  const getShowThemes = (
    show:
      | Pick<ItemRow, 'rating_key' | 'tvdb_id' | 'tmdb_id'>
      | null
      | undefined,
  ) =>
    isThemeMusicActive
      ? [
          getPlexThemeUrl(settings, show?.rating_key),
          getThemeSongUrl(show?.tvdb_id),
          getPreview(toSoundtrackItem('show', show?.tmdb_id)),
        ].filter((url) => url !== null)
      : []
  // Movies have no theme songs but the library's own
  const getMovieThemes = (movie: Pick<ItemRow, 'rating_key' | 'tmdb_id'>) =>
    isThemeMusicActive
      ? [
          getPlexThemeUrl(settings, movie.rating_key),
          getPreview(toSoundtrackItem('movie', movie.tmdb_id)),
        ].filter((url) => url !== null)
      : []
  // A person's most watched titles stand in for them, each tried in turn
  const getPersonThemes = (
    people: TopPerson[],
    getThemes: (
      title: Pick<ItemRow, 'rating_key' | 'tvdb_id' | 'tmdb_id'>,
    ) => string[],
  ) =>
    people.map(({ themeTitles }) =>
      themeTitles.flatMap((title) =>
        getThemes({
          rating_key: title.ratingKey,
          tvdb_id: title.tvdbId,
          tmdb_id: title.tmdbId,
        }),
      ),
    )
  // The song itself from Plex, which other media servers don't stream
  const getTrackMusic = (track: TopTrack | null | undefined) =>
    [
      getPlexTrackUrl(settings, track?.ratingKey),
      getPreview(toSongItem(track)),
    ].filter((url) => url !== null)
  const artistTracks = isThemeMusicActive
    ? getArtistTopTracks(
        plays,
        topMediaItems.audio,
        settings.general.minPlayPercent,
      )
    : []
  // A title card's theme song, or an artist's most played track
  const getCardMusic = (
    card: { type: TitleCard['type']; item: ItemRow } | null | undefined,
    cardPlays = plays,
  ): string[] => {
    if (!card || !isThemeMusicActive) {
      return []
    }

    switch (card.type) {
      case 'show':
        return getShowThemes(card.item)
      case 'movie':
        return getMovieThemes(card.item)
      default:
        return getArtistTopTracks(
          cardPlays,
          [card.item],
          settings.general.minPlayPercent,
        ).flatMap(getTrackMusic)
    }
  }
  const toCard = (social: SocialItem | null | undefined) =>
    social && { type: social.type, item: social.data }
  const { titleMoments: titles, social: socialMoments } = userRewind
  const themes: RewindThemes = {
    showThemes: topMediaItems.shows.map((show) => getShowThemes(show)),
    bingeThemes: getShowThemes(userRewind.moments.binge?.item),
    movieThemes: topMediaItems.movies.map(getMovieThemes),
    showActorThemes: getPersonThemes(people.showActors, getShowThemes),
    movieActorThemes: getPersonThemes(people.movieActors, getMovieThemes),
    directorThemes: getPersonThemes(people.directors, getMovieThemes),
    topTrack: isThemeMusicActive ? getTrackMusic(topTrack) : [],
    artistTracks: artistTracks.map(getTrackMusic),
    titleThemes: {
      comfortWatch: getCardMusic(titles.comfortWatch),
      timeTravel: getCardMusic(titles.timeTravel?.oldest),
      discovery: getCardMusic(titles.discoveries?.top),
      onlyYou: getCardMusic(toCard(socialMoments.onlyYou?.item)),
      requestsReach: getCardMusic(toCard(socialMoments.requestsReach?.item)),
      serverMovie: getCardMusic(toCard(socialMoments.serverYear?.movie)),
      serverShow: getCardMusic(toCard(socialMoments.serverYear?.show)),
      firstPlay: getCardMusic(
        userRewind.firstPlay?.item && {
          type: userRewind.firstPlay.item.type,
          item: userRewind.firstPlay.item.data,
        },
        // The first play can be from before the period
        allPlays ?? plays,
      ),
    },
  }

  // Searched for from here on, so they're in by the time their stories show
  warmPreviews(previewItems)

  return { userRewind, themes }
}

type Props = {
  searchParams: Promise<{
    userId?: string
    // Signs a shared link to the user's Rewind
    key?: string
    // A calendar year's edition, the latest without one
    year?: string
  }>
}

export default async function RewindPage({ searchParams }: Props) {
  const { userId, key, year } = await searchParams

  return (
    <Suspense fallback={<Loading />} key={`${userId}|${key}|${year}`}>
      <RewindContent userId={userId} shareKey={key} year={year} />
    </Suspense>
  )
}
