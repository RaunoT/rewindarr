import { Play } from '@/types/playHistory'
import { Settings } from '@/types/settings'
import { TautulliMetadata } from '@/types/tautulli'
import fetchTautulli from './fetchTautulli'

// Bound both the number of requests and concurrent requests. Do not sample a
// larger set, which would make a partial lookup look like the oldest album.
const MAX_ALBUMS = 100
const CONCURRENCY = 8

export async function enrichRewindAlbumYears<T extends Play>(
  plays: T[],
  settings: Settings,
): Promise<T[]> {
  if (settings.connection.statisticsSource !== 'tautulli') return plays

  const keys = [
    ...new Set(
      plays.flatMap((play) =>
        play.mediaType === 'track' &&
        play.parentRatingKey &&
        play.albumYear == null
          ? [play.parentRatingKey]
          : [],
      ),
    ),
  ]

  if (!keys.length || keys.length > MAX_ALBUMS) return plays

  const years = new Map<string, number>()

  for (let i = 0; i < keys.length; i += CONCURRENCY) {
    await Promise.all(
      keys.slice(i, i + CONCURRENCY).map(async (key) => {
        const response = await fetchTautulli<TautulliMetadata>(
          'get_metadata',
          { rating_key: key },
          true,
          { missingMessage: /^Unable to retrieve metadata/ },
        )
        const metadata = response?.response?.data
        const year = Number(metadata?.year)

        if (
          metadata?.media_type === 'album' &&
          Number.isInteger(year) &&
          year >= 1800 &&
          year <= new Date().getUTCFullYear() + 1
        ) {
          years.set(key, year)
        }
      }),
    )
  }

  return plays.map((play) => {
    const year = play.parentRatingKey && years.get(play.parentRatingKey)

    return play.mediaType === 'track' && play.albumYear == null && year
      ? { ...play, albumYear: year }
      : play
  })
}
