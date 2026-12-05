import { RewindStory } from '@/types/rewind'
import { secondsToTime } from '@/utils/formatting'
import { Nostalgia } from '@/utils/rewindParity'
import clsx from 'clsx'
import { useFormatter, useTranslations } from 'next-intl'
import RewindStat from '../RewindStat'
import TitleMomentCard from '../TitleMomentCard'
import { MusicRows, StoryScrollRegion } from './Rankings'

export function OldestAlbum({ userRewind }: RewindStory) {
  const t = useTranslations('Rewind.Parity')
  const album = userRewind.parity.music.oldestAlbum

  return (
    album && (
      <RewindStat noScale>
        <h2 className='rewind-cat'>{t('oldestAlbum')}</h2>
        <div className='mt-4 text-base leading-normal font-normal tracking-normal'>
          <MusicRows
            isRanked={false}
            items={[album]}
            mediaServer={userRewind.media_server}
          />
        </div>
      </RewindStat>
    )
  )
}

export function MovieCompletion({ userRewind }: RewindStory) {
  const t = useTranslations('Rewind.Parity')
  const format = useFormatter()
  const completion = userRewind.parity.movies.averageCompletion

  return (
    completion && (
      <RewindStat noScale>
        <h2>{t('movieCompletion')}</h2>
        <p className='rewind-stat mt-3'>
          {format.number(completion.percent / 100, {
            style: 'percent',
            maximumFractionDigits: 1,
          })}
        </p>
        <p className='mt-2 text-base font-normal'>
          {t('completionTitles', { count: completion.titleCount })}
        </p>
      </RewindStat>
    )
  )
}

export function MostPaused({ userRewind, settings }: RewindStory) {
  const t = useTranslations()
  const { mostPaused, pauseCoverage } = userRewind.parity.movies

  return (
    mostPaused && (
      <RewindStat noScale>
        <h2>{t('Rewind.Parity.mostPaused')}</h2>
        <p className='rewind-stat mt-3'>
          {secondsToTime(mostPaused.pausedMs / 1000, t)}
        </p>
        {pauseCoverage === 'partial' && (
          <p className='mt-2 text-base font-normal'>
            {t('Rewind.Parity.partialPause')}
          </p>
        )}
        <TitleMomentCard
          card={{ type: 'movie', item: mostPaused.item }}
          mediaServer={userRewind.media_server}
          settings={settings}
        />
      </RewindStat>
    )
  )
}

export function OldestMovie({ userRewind, settings }: RewindStory) {
  const t = useTranslations('Rewind.Parity')
  const item = userRewind.parity.movies.oldest

  return (
    item && (
      <RewindStat noScale>
        <h2>{t('oldestMovie')}</h2>
        <p className='rewind-stat mt-3'>{item.year}</p>
        <TitleMomentCard
          card={{ type: 'movie', item }}
          mediaServer={userRewind.media_server}
          settings={settings}
          isYearShown={false}
        />
      </RewindStat>
    )
  )
}

export function LongestEpisode({ userRewind, settings }: RewindStory) {
  const t = useTranslations()
  const highlight = userRewind.parity.shows.longestEpisode

  return (
    highlight && (
      <RewindStat noScale>
        <h2>{t('Rewind.Parity.longestEpisode')}</h2>
        <p className='rewind-cat mt-2'>{highlight.title}</p>
        {highlight.season !== null && highlight.episode !== null && (
          <p className='mt-2 text-base font-normal'>
            {t('Rewind.Parity.episodeNumber', {
              season: highlight.season,
              episode: highlight.episode,
            })}
          </p>
        )}
        <p className='mt-3 text-base font-normal'>
          {secondsToTime(highlight.durationMs / 1000, t)}
          {' · '}
          {t('MediaItem.statPlays', { count: highlight.plays })}
        </p>
        <TitleMomentCard
          card={{ type: 'show', item: highlight.show }}
          mediaServer={userRewind.media_server}
          settings={settings}
          isPlaybackShown={false}
        />
      </RewindStat>
    )
  )
}

export function ShowBuddy({ userRewind, settings }: RewindStory) {
  const t = useTranslations()
  const buddy = userRewind.social.showBuddy

  return (
    buddy && (
      <RewindStat noScale>
        <h2>{t('Rewind.Parity.showBuddy')}</h2>
        <p className='rewind-cat mt-2'>{buddy.name}</p>
        <p className='mt-3 text-base font-normal'>
          {t('Rewind.Parity.buddyTime', {
            time: secondsToTime(buddy.combinedMs / 1000, t),
          })}
        </p>
        <TitleMomentCard
          card={{ type: 'show', item: buddy.show }}
          mediaServer={userRewind.media_server}
          settings={settings}
          isPlaybackShown={false}
        />
      </RewindStat>
    )
  )
}

export function NostalgiaStory({
  data,
  type,
}: {
  data: Nostalgia
  type: 'movies' | 'shows'
}) {
  const t = useTranslations('Rewind.Parity')
  const format = useFormatter()
  const [first] = data.years
  const last = data.years.at(-1)
  const shares = new Map(data.years.map(({ year, percent }) => [year, percent]))
  const max = Math.max(...shares.values())

  return (
    <RewindStat noScale>
      <h2>{t(type === 'movies' ? 'movieTasteAge' : 'showTasteAge')}</h2>
      <p className='rewind-stat mt-3'>
        {t('tasteAge', { age: data.estimatedAge })}
      </p>
      <p className='mt-2 text-base font-normal'>
        {data.birthDecade < 1900
          ? t('tasteDecadeEarly', { peak: String(data.peakYear) })
          : data.birthDecade >= 2020
            ? t('tasteDecadeRecent', { peak: String(data.peakYear) })
            : t('tasteDecade', {
                decade: String(data.birthDecade),
                peak: String(data.peakYear),
              })}
      </p>
      <p className='mt-2 text-sm font-normal text-neutral-300'>
        {t('tasteExplanation')}
      </p>
      {first && last && (
        <StoryScrollRegion
          label={t('yearWeights')}
          className='mt-4 max-h-[min(35dvh,16rem)] text-sm'
        >
          <ol>
            {Array.from({ length: last.year - first.year + 1 }, (_, index) => {
              const year = first.year + index
              const percent = shares.get(year) ?? 0
              const peak = year === data.peakYear

              return (
                <li
                  key={year}
                  className={clsx(
                    'grid grid-cols-[5ch_1fr_7ch] items-center gap-2 py-0.5 tabular-nums',
                    peak && 'font-semibold text-amber-200',
                  )}
                >
                  <span>
                    {year}
                    {peak && <span className='sr-only'>{t('peakYear')}</span>}
                  </span>
                  <div
                    aria-hidden='true'
                    className='h-2 rounded-full bg-white/10'
                  >
                    <div
                      className={clsx(
                        'h-full rounded-full',
                        peak ? 'bg-amber-300' : 'bg-white/60',
                      )}
                      style={{ width: `${(percent / max) * 100}%` }}
                    />
                  </div>
                  <span className='text-right'>
                    {format.number(percent / 100, {
                      style: 'percent',
                      maximumFractionDigits: 1,
                    })}
                  </span>
                </li>
              )
            })}
          </ol>
        </StoryScrollRegion>
      )}
    </RewindStat>
  )
}
