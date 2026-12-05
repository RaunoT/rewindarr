import { MEDIA_ICONS } from '@/components/icons'
import MediaItems from '@/components/MediaItem/MediaItems'
import { RewindStory } from '@/types/rewind'
import { SocialItem } from '@/types/rewindSocial'
import { secondsToTime } from '@/utils/formatting'
import { hasRewindPlays } from '@/utils/helpers'
import { getServerName } from '@/utils/mediaServerName'
import { UsersIcon } from '@heroicons/react/24/outline'
import { useFormatter, useTranslations } from 'next-intl'
import RewindBreakdown from '../RewindBreakdown'
import RewindCat from '../RewindCat'
import RewindStat from '../RewindStat'
import { TITLE_STEPS } from '../storyMusic'

export default function StoryServerYear({ userRewind, settings }: RewindStory) {
  const t = useTranslations('Rewind.ServerYear')
  const translate = useTranslations()
  const format = useFormatter()
  const { serverYear, serverRankings } = userRewind.social

  if (!serverYear) {
    return null
  }

  const hasPlays = hasRewindPlays(userRewind)
  // "0%" would read as if the user played nothing. Without a play that counts,
  // the user's short plays would belie the lead-in.
  const hasShare = hasPlays && Math.round(serverYear.share * 100) > 0
  const media =
    serverRankings &&
    ([
      { type: 'movie', ms: serverRankings.moviesMs },
      { type: 'show', ms: serverRankings.showsMs },
      { type: 'artist', ms: serverRankings.musicMs },
    ] as const)

  function renderItem(item: SocialItem) {
    return (
      <div className='text-base leading-normal font-normal tracking-normal'>
        <MediaItems
          type={item.type}
          items={[item.data]}
          mediaServer={userRewind.media_server}
          rows
          settings={settings}
          isRanked={false}
        />
      </div>
    )
  }

  return (
    <>
      <RewindStat>
        <p>
          {/* Leads in to everyone else's year for a user who played nothing */}
          {t.rich(hasPlays ? 'duration' : 'durationAway', {
            usersValue: serverYear.users,
            durationValue: serverYear.duration,
            serverName: getServerName(settings),
            users: (chunks) => (
              <RewindCat icon={<UsersIcon />}>{chunks}</RewindCat>
            ),
            duration: (chunks) => <span className='rewind-stat'>{chunks}</span>,
          })}
        </p>
      </RewindStat>

      {hasShare && (
        <RewindStat step={1}>
          <p>
            {t.rich('share', {
              shareValue: format.number(serverYear.share, { style: 'percent' }),
              share: (chunks) => <span className='rewind-stat'>{chunks}</span>,
            })}
          </p>
        </RewindStat>
      )}

      {serverYear.movie && (
        <RewindStat step={TITLE_STEPS.serverMovie} noScale>
          <p className='mb-2'>
            {t.rich('movie', {
              titleValue: serverYear.movie.data.title,
              title: (chunks) => <span className='rewind-cat'>{chunks}</span>,
              movies: (chunks) => (
                <RewindCat icon={<MEDIA_ICONS.movie />}>{chunks}</RewindCat>
              ),
            })}
          </p>

          {renderItem(serverYear.movie)}
        </RewindStat>
      )}

      {serverYear.show && (
        <RewindStat step={TITLE_STEPS.serverShow} noScale>
          <p className='mb-2'>
            {t.rich('show', {
              titleValue: serverYear.show.data.title,
              title: (chunks) => <span className='rewind-cat'>{chunks}</span>,
              shows: (chunks) => (
                <RewindCat icon={<MEDIA_ICONS.show />}>{chunks}</RewindCat>
              ),
            })}
          </p>

          {renderItem(serverYear.show)}
        </RewindStat>
      )}
      {media && media.some(({ ms }) => ms > 0) && (
        <RewindStat step={TITLE_STEPS.serverShow + 1} noScale>
          <h2>{translate('Rewind.Parity.serverTime')}</h2>
          <RewindBreakdown
            items={media.flatMap(({ type, ms }) =>
              ms > 0
                ? [
                    {
                      type,
                      value: secondsToTime(ms / 1000, translate),
                      share: null,
                      otherShare: null,
                    },
                  ]
                : [],
            )}
          />
        </RewindStat>
      )}
    </>
  )
}
