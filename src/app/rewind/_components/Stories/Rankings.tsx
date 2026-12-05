import MediaItems from '@/components/MediaItem/MediaItems'
import MediaLink, { MediaLinkIcon } from '@/components/MediaItem/MediaLink'
import PosterImage from '@/components/PosterImage'
import { PublicSettings } from '@/types/settings'
import { MediaServer, ItemRow } from '@/types/statsSource'
import { secondsToTime } from '@/utils/formatting'
import { getImageProxyUrl } from '@/utils/imageProxy'
import { Ranked, RankedMusic } from '@/utils/rewindParity'
import clsx from 'clsx'
import { useTranslations } from 'next-intl'
import { ReactNode, useState } from 'react'
import RewindStat from '../RewindStat'
import useCountdown from '../useCountdown'

type Props<T> = {
  title: string
  ranking: Ranked<T>
  children: (rows: T[], shownFrom?: number) => ReactNode
  countdown?: T[]
}

// A focusable scroll region supports the native scrolling keys and keeps
// keyboard and touch gestures from advancing the slide.
// oxlint-disable jsx-a11y/no-noninteractive-tabindex
export function StoryScrollRegion({
  label,
  className,
  children,
}: {
  label: string
  className: string
  children: ReactNode
}) {
  return (
    <section
      aria-label={label}
      data-trigger
      tabIndex={0}
      className={clsx(
        'overflow-y-auto overscroll-contain rounded-md pr-2 font-normal tracking-normal focus-visible:focus-ring',
        className,
      )}
    >
      {children}
    </section>
  )
}
// oxlint-enable jsx-a11y/no-noninteractive-tabindex

function Ranking<T>({ title, ranking, children, countdown }: Props<T>) {
  const t = useTranslations('Rewind.Parity')
  const [sort, setSort] = useState<keyof Ranked<T>>('duration')
  const shownFrom = useCountdown(countdown?.length ?? 0)
  const isRevealed = shownFrom === 0

  return (
    <RewindStat noScale>
      <h2 className='rewind-cat'>{title}</h2>
      {isRevealed && ranking.plays.length > 0 && (
        <label className='mt-3 flex items-center gap-3 text-sm font-normal tracking-normal'>
          {t('sortBy')}
          <select
            className='rounded-md border border-white/30 bg-neutral-900 px-2 py-2 text-white'
            value={sort}
            onChange={(event) =>
              setSort(
                event.currentTarget.value === 'plays' ? 'plays' : 'duration',
              )
            }
          >
            <option value='duration'>{t('sortDuration')}</option>
            <option value='plays'>{t('sortPlays')}</option>
          </select>
        </label>
      )}
      <StoryScrollRegion
        label={title}
        className='mt-2 max-h-[min(54dvh,30rem)] text-base leading-normal'
      >
        {isRevealed
          ? children(ranking[sort])
          : children(countdown ?? [], shownFrom)}
      </StoryScrollRegion>
    </RewindStat>
  )
}

export function MediaRanking({
  title,
  ranking,
  countdown,
  type,
  mediaServer,
  settings,
  userId,
}: {
  title: string
  ranking: Ranked<ItemRow>
  countdown?: ItemRow[]
  type: 'movie' | 'show' | 'artist' | 'users'
  mediaServer: MediaServer | null
  settings: PublicSettings
  userId?: string
}) {
  return (
    <Ranking title={title} ranking={ranking} countdown={countdown}>
      {(items, shownFrom) => (
        <MediaItems
          items={items}
          type={type}
          mediaServer={mediaServer}
          settings={settings}
          loggedInUserId={userId}
          shownFrom={shownFrom}
          activeStats={
            type === 'users'
              ? ['duration', 'plays']
              : ['year', 'duration', 'plays']
          }
          showTotalPlays
        />
      )}
    </Ranking>
  )
}

export function MusicRows({
  items,
  mediaServer,
  isRanked = true,
}: {
  items: RankedMusic[]
  mediaServer: MediaServer | null
  isRanked?: boolean
}) {
  const t = useTranslations()
  const rows = items.map((item, index) => {
    const link =
      mediaServer && item.ratingKey
        ? { mediaServer, ratingKey: item.ratingKey }
        : null
    const poster = (
      <div className='poster-frame relative isolate aspect-square size-12 shrink-0 overflow-hidden rounded-md'>
        <PosterImage
          srcs={[item.thumb && getImageProxyUrl(item.thumb)]}
          type='artist'
          sizes='48px'
        />
        {link && <MediaLinkIcon link={link} />}
      </div>
    )

    return (
      <li
        key={item.key}
        className='flex items-center gap-3 border-b border-white/10 py-2 last:border-0'
      >
        {isRanked && (
          <span className='w-5 shrink-0 text-right text-neutral-300 tabular-nums'>
            {index + 1}
          </span>
        )}
        {link ? (
          <MediaLink title={item.title} link={link}>
            {poster}
          </MediaLink>
        ) : (
          poster
        )}
        <div className='min-w-0'>
          <p className='font-semibold'>{item.title}</p>
          {item.artist && (
            <p className='text-sm text-neutral-300'>{item.artist}</p>
          )}
          <p className='flex flex-wrap gap-x-3 text-sm text-neutral-300'>
            {item.year && <span>{item.year}</span>}
            <span>{secondsToTime(item.durationMs / 1000, t)}</span>
            <span>{t('MediaItem.statPlays', { count: item.plays })}</span>
          </p>
        </div>
      </li>
    )
  })

  return isRanked ? <ol>{rows}</ol> : <ul>{rows}</ul>
}

export function MusicRanking({
  title,
  ranking,
  mediaServer,
}: {
  title: string
  ranking: Ranked<RankedMusic>
  mediaServer: MediaServer | null
}) {
  return (
    <Ranking title={title} ranking={ranking}>
      {(items) => <MusicRows items={items} mediaServer={mediaServer} />}
    </Ranking>
  )
}
