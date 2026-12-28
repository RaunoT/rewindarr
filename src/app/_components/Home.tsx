'use client'

import AppIcon from '@/components/AppIcon'
import Avatar from '@/components/Avatar'
import Loader from '@/components/Loader'
import usePlexAuth from '@/hooks/usePlexAuth'
import { PublicSettings } from '@/types/settings'
import { APP_NAME } from '@/utils/constants'
import { useSession } from 'next-auth/react'
import { useTranslations } from 'next-intl'
import JellyfinLoginForm from './JellyfinLoginForm'
import LoginWithPlexLabel from './LoginWithPlexLabel'
import signOutInPlace from './signOutInPlace'

type Props = {
  settings: PublicSettings
  missingSetting: string | null
  siteUrl?: string
  // What a signed-in viewer can open: a Rewind, and its year while it's new,
  // or the other pages
  hasRewind: boolean
  hasStats: boolean
  newRewindYear: number | null
}

// Shown until there's something to browse: before logging in, or while an
// admin still has to finish the setup
export default function Home({
  settings,
  missingSetting,
  siteUrl,
  hasRewind,
  hasStats,
  newRewindYear,
}: Props) {
  const { isLoading, error, handleLogin } = usePlexAuth(siteUrl)
  const { data: session, status } = useSession()
  const isLoggedIn = status === 'authenticated'
  const t = useTranslations('Home')
  const tCommon = useTranslations('Common')

  if (isLoading || status === 'loading') {
    return <Loader />
  }

  return (
    <div className='glass-sheet animate-fade-in flex w-full max-w-sm flex-col items-center text-center'>
      {!session?.user?.image && (
        <AppIcon className='animate-fade-up mb-5 size-16' preload />
      )}
      {session?.user?.image && (
        <div className='animate-fade-up relative mb-5 size-20 overflow-hidden rounded-full shadow-xl ring-1 shadow-black/40 ring-white/20'>
          <Avatar
            src={session.user.image}
            name={session.user.name ?? ''}
            alt={tCommon('profilePictureAlt', {
              name: session.user.name ?? '',
            })}
            sizes='10rem'
            preload
          />
        </div>
      )}

      {missingSetting ? (
        <>
          <h1 className='mb-2 text-2xl font-semibold tracking-tight'>
            {t('setupRequired')}
          </h1>
          <p className='mb-8 text-neutral-300'>
            {t('setupRequiredDescription')}
          </p>
        </>
      ) : (
        <>
          <h1 className='animate-fade-up animation-delay-300 mb-4 max-w-full text-[2.5rem] leading-none font-bold tracking-tight text-balance wrap-anywhere'>
            {settings.general.serverName
              ? settings.general.serverName
              : APP_NAME}
          </h1>
          {/* What signing in is for, as people often arrive from a link. The
              Rewind tile's own words, which the sign-in leads to. Nothing
              when signing in opens nothing. */}
          {!isLoggedIn && (hasRewind || hasStats) && (
            <p className='animate-fade-up animation-delay-500 mb-6 text-balance text-neutral-300'>
              {!hasRewind
                ? t('loginStats')
                : newRewindYear === null
                  ? t('rewindDescription')
                  : t('rewindEdition', { year: String(newRewindYear) })}
            </p>
          )}
        </>
      )}

      <div className='animate-fade-in animation-delay-700 flex w-full flex-col gap-3'>
        {!isLoggedIn &&
          (settings.connection.mediaServerType === 'jellyfin' ? (
            <JellyfinLoginForm
              isQuickConnectFirst={settings.connection.isQuickConnectFirst}
            />
          ) : (
            <button
              className='button button--plex w-full'
              onClick={handleLogin}
              disabled={isLoading}
            >
              <LoginWithPlexLabel />
            </button>
          ))}
        {error && (
          <p role='alert' className='text-danger text-sm'>
            {t(`loginError.${error}`)}
          </p>
        )}
        {isLoggedIn && (
          <button
            onClick={signOutInPlace}
            className='link mx-auto w-fit text-sm'
          >
            {t('signOut')}
          </button>
        )}
      </div>
    </div>
  )
}
