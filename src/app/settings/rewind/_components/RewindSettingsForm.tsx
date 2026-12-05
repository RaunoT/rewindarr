'use client'

import DatePicker from '@/components/DatePicker'
import { MEDIA_ICONS, STAT_ICONS } from '@/components/icons'
import MultiSelect from '@/components/MultiSelect'
import {
  PublicSettings,
  RewindPeriodType,
  RewindSettings,
  SettingsFormInitialState,
} from '@/types/settings'
import {
  AUTOPLAY_SPEEDS,
  MAX_REWIND_RANKING_LIMIT,
  REWIND_STORIES,
  RewindStoryId,
} from '@/utils/constants'
import { getOpenPages, Viewer } from '@/utils/helpers'
import { FIRST_YEAR, getRewindPeriodType } from '@/utils/rewindPeriod'
import {
  BackwardIcon,
  CalendarDaysIcon,
  CalendarIcon,
  ChartBarIcon,
  ClockIcon,
  FingerPrintIcon,
  ForwardIcon,
  HeartIcon,
  PhotoIcon,
  SparklesIcon,
  TagIcon,
  UserIcon,
  UsersIcon,
  VideoCameraIcon,
} from '@heroicons/react/24/outline'
import { useFormatter, useTranslations } from 'next-intl'
import Link from 'next/link'
import { ComponentType, SVGProps, useActionState, useState } from 'react'
import { Switch } from 'react-aria-components'
import SettingsForm from '../../_components/SettingsForm'
import saveRewindSettings from '../_actions/updateRewindSettings'
import RewindMusicUpload from './RewindMusicUpload'
import RewindReleaseDate from './RewindReleaseDate'
import RewindShareLinks, { ShareUser } from './RewindShareLinks'

type Props = {
  settings: PublicSettings
  currentYear: number
  // Each user's shared link, while users can see their own Rewind
  shareUsers?: Promise<ShareUser[] | null>
}

type RewindFormState = SettingsFormInitialState<Partial<RewindSettings>>

const PERIOD_TYPES: RewindPeriodType[] = [
  'calendarYear',
  'pastYear',
  'specificYear',
  'custom',
]
// Each story's own icon, where it has one
const STORY_ICONS: Record<
  RewindStoryId,
  ComponentType<SVGProps<SVGSVGElement>>
> = {
  total: ClockIcon,
  months: ChartBarIcon,
  year_over_year: BackwardIcon,
  shows: MEDIA_ICONS.show,
  shows_top: MEDIA_ICONS.show,
  shows_longest_episode: ClockIcon,
  shows_buddy: UsersIcon,
  shows_nostalgia: ChartBarIcon,
  shows_actors: UserIcon,
  shows_genres: TagIcon,
  movies: MEDIA_ICONS.movie,
  movies_top: MEDIA_ICONS.movie,
  movies_completion: ChartBarIcon,
  movies_paused: ClockIcon,
  movies_oldest: CalendarIcon,
  movies_nostalgia: ChartBarIcon,
  movies_directors: VideoCameraIcon,
  movies_actors: UserIcon,
  movies_genres: TagIcon,
  audio: MEDIA_ICONS.artist,
  audio_tracks: MEDIA_ICONS.artist,
  audio_albums: MEDIA_ICONS.artist,
  audio_top: MEDIA_ICONS.artist,
  audio_oldest_album: CalendarIcon,
  comfort_watch: HeartIcon,
  time_travel: ClockIcon,
  discoveries: SparklesIcon,
  binge: ForwardIcon,
  biggest_day: CalendarIcon,
  habits_day: CalendarDaysIcon,
  habits_hour: ClockIcon,
  taste_match: UserIcon,
  only_you: FingerPrintIcon,
  users_top: UsersIcon,
  requests: STAT_ICONS.requests,
  requests_reach: STAT_ICONS.requests,
  server_year: UsersIcon,
  server_movies_top: MEDIA_ICONS.movie,
  server_shows_top: MEDIA_ICONS.show,
  server_artists_top: MEDIA_ICONS.artist,
  libraries: STAT_ICONS.size,
  first_play: CalendarIcon,
  personality: SparklesIcon,
  summary: PhotoIcon,
}
// Only told with Seerr
const REQUEST_STORIES: RewindStoryId[] = ['requests', 'requests_reach']
// Where users start depends on what they can open
const USER: Viewer = { isLoggedIn: true, isAdmin: false }

export default function RewindSettingsForm({
  settings,
  currentYear,
  shareUsers,
}: Props) {
  const [isActive, setIsActive] = useState<boolean>(settings.rewind.isActive)
  const [period, setPeriod] = useState<RewindPeriodType>(
    getRewindPeriodType(settings),
  )
  const [isAdminOnly, setIsAdminOnly] = useState<boolean>(
    settings.rewind.isAdminOnly,
  )
  const t = useTranslations('Settings.Rewind')
  const tCommon = useTranslations('Common')
  const tNav = useTranslations('Settings.Nav')
  const format = useFormatter()
  // As saved on their own pages
  const openPages = getOpenPages(settings, USER).filter(
    (page) => page !== 'rewind',
  )
  const storyOptions = REWIND_STORIES.filter(
    (story) =>
      settings.connection.isSeerrActive || !REQUEST_STORIES.includes(story),
  ).map((story) => {
    const Icon = STORY_ICONS[story]

    return { value: story, label: t(`stories.${story}`), icon: <Icon /> }
  })
  const initialState: RewindFormState = {
    message: '',
    status: '',
    fields: {
      ...settings.rewind,
    },
  }
  const [formState, formAction] = useActionState<RewindFormState, FormData>(
    saveRewindSettings,
    initialState,
  )
  const rewindSettings = {
    ...settings.rewind,
    ...formState.fields,
  }

  return (
    <SettingsForm
      formState={formState}
      formAction={formAction}
      isSetup={!rewindSettings.complete}
    >
      <section className='group-settings group'>
        <h2 className='heading-settings'>{tCommon('status')}</h2>
        <Switch
          className='switch'
          name='isActive'
          isSelected={isActive}
          onChange={setIsActive}
        >
          <div className='indicator' />
          <span className='label'>
            <span className='label-wrapper'>{tCommon('enabled')}</span>
          </span>
        </Switch>
        {isActive && (
          <Switch
            key={`admin-only-${rewindSettings.isAdminOnly}`}
            className='switch items-start'
            name='isAdminOnly'
            isSelected={isAdminOnly}
            onChange={setIsAdminOnly}
          >
            <div className='indicator' />
            <span className='label'>
              <span className='label-wrapper'>{tCommon('adminOnly')}</span>
            </span>
          </Switch>
        )}
        {/* Where users start depends on the other pages too, so it's spelled
            out here */}
        {isActive && !isAdminOnly && (
          <p className='text-xs text-neutral-400 sm:pl-50'>
            {openPages.length
              ? t.rich('startsOnHome', {
                  pages: () =>
                    format.list(
                      openPages.map((page) => (
                        <Link
                          key={page}
                          href={`/settings/${page}`}
                          className='link-light text-neutral-200 underline underline-offset-2'
                        >
                          {tNav(page)}
                        </Link>
                      )),
                      { type: 'conjunction' },
                    ),
                })
              : t('startsOnRewind')}
          </p>
        )}
      </section>
      {isActive && (
        <>
          <section className='group-settings group'>
            <h2 className='heading-settings'>{t('cards')}</h2>
            <MultiSelect
              key={`hidden-stories-${rewindSettings.hiddenStories.join(',')}`}
              label={t('hiddenStories')}
              name='hiddenStories'
              options={storyOptions}
              defaultValue={rewindSettings.hiddenStories}
              placeholder={tCommon('none')}
            />
            <label className='input-wrapper'>
              <input
                key={`ranking-limit-${rewindSettings.rankingLimit}`}
                type='number'
                className='input'
                name='rankingLimit'
                defaultValue={rewindSettings.rankingLimit}
                min={1}
                max={MAX_REWIND_RANKING_LIMIT}
                required
              />
              <span className='label'>
                <span className='label-wrapper'>{t('rankingLimit')}</span>
              </span>
            </label>
            <Switch
              key={`snow-${rewindSettings.isSnowActive}`}
              className='switch'
              name='isSnowActive'
              defaultSelected={rewindSettings.isSnowActive}
            >
              <div className='indicator' />
              <span className='label'>
                <span className='label-wrapper'>{t('snow')}</span>
              </span>
            </Switch>
            <Switch
              key={`theme-music-${rewindSettings.isThemeMusicActive}`}
              className='switch items-start'
              name='isThemeMusicActive'
              defaultSelected={rewindSettings.isThemeMusicActive}
            >
              <div className='indicator' />
              <span className='label'>
                <span className='label-wrapper'>{t('themeMusic')}</span>
                <small>{t('themeMusicDescription')}</small>
              </span>
            </Switch>
            <RewindMusicUpload initialMusic={settings.rewind.music} />
          </section>
          <section className='group-settings group'>
            <h2 className='heading-settings'>{t('autoplay')}</h2>
            <Switch
              key={`autoplay-${rewindSettings.isAutoplayActive}`}
              className='switch'
              name='isAutoplayActive'
              defaultSelected={rewindSettings.isAutoplayActive}
            >
              <div className='indicator' />
              <span className='label'>
                <span className='label-wrapper'>{t('autoplayDefault')}</span>
              </span>
            </Switch>
            <label className='input-wrapper'>
              <span className='select-wrapper'>
                <select
                  key={`autoplay-speed-${rewindSettings.autoplaySpeed}`}
                  className='input'
                  name='autoplaySpeed'
                  defaultValue={rewindSettings.autoplaySpeed}
                >
                  {AUTOPLAY_SPEEDS.map((speed) => (
                    <option key={speed} value={speed}>
                      {t(`autoplaySpeeds.${speed}`)}
                    </option>
                  ))}
                </select>
              </span>
              <span className='label'>
                <span className='label-wrapper'>{t('autoplaySpeed')}</span>
              </span>
            </label>
          </section>
          <section className='group-settings group'>
            <h2 className='heading-settings'>{t('period')}</h2>
            <label className='input-wrapper'>
              <span className='select-wrapper'>
                <select
                  className='input'
                  name='period'
                  value={period}
                  onChange={(e) =>
                    setPeriod(e.target.value as RewindPeriodType)
                  }
                >
                  {PERIOD_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {t(`periods.${type}`)}
                    </option>
                  ))}
                </select>
              </span>
              <span className='label'>
                <span className='label-wrapper'>{t('covers')}</span>
                <small>{t(`periodDescriptions.${period}`)}</small>
              </span>
            </label>
            {period === 'calendarYear' && (
              <RewindReleaseDate
                key={`release-date-${rewindSettings.releaseDate}`}
                defaultValue={rewindSettings.releaseDate}
                year={currentYear}
              />
            )}
            {period === 'specificYear' && (
              <label className='input-wrapper'>
                <input
                  key={`year-${rewindSettings.year}`}
                  type='number'
                  className='input'
                  name='year'
                  // Last year's is the one most likely to be over
                  defaultValue={rewindSettings.year ?? currentYear - 1}
                  min={FIRST_YEAR}
                  max={currentYear}
                  required
                />
                <span className='label'>
                  <span className='label-wrapper'>{tCommon('year')}</span>
                </span>
              </label>
            )}
            {period === 'custom' && (
              <DatePicker
                key={`start-date-${rewindSettings.startDate}`}
                label={tCommon('startDate')}
                name='startDate'
                defaultValue={rewindSettings.startDate}
                required
              />
            )}
          </section>
          {/* While users can open their own Rewind, which the links lead to */}
          {!isAdminOnly && (
            <section className='group-settings group'>
              <h2 className='heading-settings'>{t('shareLinks')}</h2>
              <Switch
                key={`share-login-${rewindSettings.isShareLoginRequired}`}
                className='switch items-start'
                name='isShareLoginRequired'
                defaultSelected={rewindSettings.isShareLoginRequired}
              >
                <div className='indicator' />
                <span className='label'>
                  <span className='label-wrapper'>{t('shareLogin')}</span>
                  <small>{t('shareLoginDescription')}</small>
                </span>
              </Switch>
              {/* As saved, until a save opens or closes Rewind to users */}
              {shareUsers && <RewindShareLinks users={shareUsers} />}
            </section>
          )}
        </>
      )}
    </SettingsForm>
  )
}
