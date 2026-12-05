import { RewindSocial, SocialItem } from '@/types/rewindSocial'
import { ItemRow, Library, PlayPeriod } from '@/types/statsSource'
import { uniqBy } from 'lodash'
import { getTranslations } from 'next-intl/server'
import { secondsToTime } from './formatting'
import { fetchRewindRequests } from './getRewind'
import getSettings from './getSettings'
import { isSeerrActive } from './historyRequests'
import { toItemRow } from './playStats'
import {
  getOnlyYou,
  getShowBuddy,
  getSocialRankings,
  sortSocialTitles,
  getRequestsReach,
  getServerYear,
  TitleStat,
} from './rewindSocial'
import { getStatsSource } from './statsSource'

// How the user's year compares with everyone else's. Everyone's plays are read
// once for all of it.
export default async function getRewindSocial(
  userId: string,
  libraries: Library[],
  period: PlayPeriod,
  options: {
    isOthersHidden: boolean
    users: ItemRow[] | null
    limit: number
  } = { isOthersHidden: true, users: null, limit: 10 },
): Promise<RewindSocial> {
  const settings = getSettings()
  const source = getStatsSource(settings)
  const { since, until } = period
  const { excludedUsers, minPlayPercent } = settings.general
  const [t, serverPlays, userPlays, requests] = await Promise.all([
    getTranslations(),
    source.getHistoryPlays({ since, until, libraries }),
    // Everyone's plays leave excluded users out, so an excluded user's own
    // are added back
    excludedUsers.includes(userId)
      ? source.getHistoryPlays({ since, until, userId, libraries })
      : [],
    isSeerrActive(settings) ? fetchRewindRequests(since, until) : null,
  ])
  const plays = uniqBy([...serverPlays, ...userPlays], 'id')
  const onlyYou = getOnlyYou(plays, userId, minPlayPercent)
  const reach =
    requests && getRequestsReach(requests, plays, userId, minPlayPercent)
  const server = getServerYear(plays, userId, minPlayPercent)

  // The poster and ratings, with the story's own plays, time and people
  async function toItem(title?: TitleStat | null): Promise<SocialItem | null> {
    if (!title) {
      return null
    }

    const data = await source.getPlayItem(title.play)

    return {
      data: {
        ...data,
        total_plays: title.plays,
        total_duration: title.duration,
        users_watched: title.users,
      },
      type: title.play.mediaType === 'movie' ? 'movie' : 'show',
    }
  }

  const [onlyYouItem, reachItem, movieItem, showItem] = await Promise.all([
    toItem(onlyYou?.top),
    toItem(reach?.top),
    toItem(server?.movie),
    toItem(server?.show),
  ])
  const limit = Math.min(20, Math.max(1, Math.trunc(options.limit) || 10))
  const rankings =
    server && !options.isOthersHidden
      ? getSocialRankings(plays, minPlayPercent)
      : null
  const buddy =
    !options.isOthersHidden && !settings.general.isAnonymized
      ? getShowBuddy(plays, userId, minPlayPercent)
      : null

  function rankedItems(titles: ReturnType<typeof getSocialRankings>['movies']) {
    const toRow = (title: (typeof titles)[number]) => ({
      ...toItemRow([title.play], minPlayPercent),
      total_plays: title.plays,
      total_duration: title.durationMs / 1000,
      users_watched: title.users,
    })

    return {
      duration: sortSocialTitles(titles, 'duration').slice(0, limit).map(toRow),
      plays: sortSocialTitles(titles, 'plays').slice(0, limit).map(toRow),
    }
  }

  // Match the existing leaderboard: keep the viewer visible outside the top
  // unless they are excluded or this is anonymous access.
  const includeViewer =
    !!rankings && !!userId && !excludedUsers.includes(userId)
  const viewer =
    includeViewer && options.users
      ? (options.users.find((row) => String(row.user_id) === String(userId)) ??
        (await source.getInactiveUser(userId)))
      : null
  const durationByUser = new Map<string, number>()

  for (const play of rankings ? serverPlays : []) {
    const id = String(play.userId)

    if (Number.isFinite(play.durationMs) && play.durationMs >= 0) {
      durationByUser.set(id, (durationByUser.get(id) ?? 0) + play.durationMs)
    }
  }

  const userDuration = (row: ItemRow) =>
    durationByUser.get(String(row.user_id)) ?? row.total_duration * 1000
  const rankUsers = (by: 'duration' | 'plays') => {
    const sorted = (options.users ?? [])
      .filter((row) => by === 'duration' || row.total_plays > 0)
      .sort(
        (a, b) =>
          (by === 'duration'
            ? userDuration(b) - userDuration(a) || b.total_plays - a.total_plays
            : b.total_plays - a.total_plays ||
              userDuration(b) - userDuration(a)) ||
          String(a.user_id).localeCompare(String(b.user_id)),
      )
    const viewerRank = sorted.findIndex(
      (row) => String(row.user_id) === String(userId),
    )
    const listed = sorted.slice(0, limit).map((row, rank) => ({ ...row, rank }))

    if (
      viewer &&
      (by === 'duration' || viewer.total_plays > 0) &&
      (viewerRank < 0 || viewerRank >= limit)
    ) {
      listed.splice(limit - 1, 1, {
        ...viewer,
        rank: viewerRank < 0 ? sorted.length : viewerRank,
      })
    }

    return listed.map((row) =>
      settings.general.isAnonymized && String(row.user_id) !== String(userId)
        ? {
            ...row,
            user: '',
            friendly_name: '',
            user_thumb: '',
            user_id: 0,
            first_played_at: undefined,
            is_anonymous: true,
          }
        : row,
    )
  }
  const movies = rankings ? rankedItems(rankings.movies) : null
  const shows = rankings ? rankedItems(rankings.shows) : null
  const artists = rankings ? rankedItems(rankings.artists) : null
  const buddyItem = buddy ? toItemRow([buddy.play], minPlayPercent) : null

  return {
    showBuddy:
      buddy && buddyItem
        ? {
            show: buddyItem,
            name: buddy.name,
            ownMs: buddy.ownMs,
            buddyMs: buddy.buddyMs,
            combinedMs: buddy.combinedMs,
          }
        : null,
    serverRankings:
      rankings && movies && shows && artists
        ? {
            moviesMs: rankings.moviesMs,
            showsMs: rankings.showsMs,
            musicMs: rankings.musicMs,
            movies,
            shows,
            artists,
            users: {
              duration: rankUsers('duration'),
              plays: rankUsers('plays'),
            },
          }
        : null,
    onlyYou:
      onlyYou && onlyYouItem
        ? { count: onlyYou.count, share: onlyYou.share, item: onlyYouItem }
        : null,
    requestsReach:
      reach && reachItem
        ? {
            users: reach.users,
            requests: reach.requests,
            duration: secondsToTime(reach.duration, t),
            item: reachItem,
            isItemWatched: reach.isTopWatched,
          }
        : null,
    serverYear: server && {
      duration: secondsToTime(server.duration, t),
      users: server.users,
      share: server.share,
      movie: movieItem,
      show: showItem,
    },
  }
}
