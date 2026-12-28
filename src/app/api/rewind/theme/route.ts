import { canPlayRewind } from '@/lib/access'
import getSettings from '@/utils/getSettings'
import { streamJellyfinTheme } from '@/utils/jellyfinAudio'
import { isSignedTheme, streamPlexAudio } from '@/utils/plexAudio'

export const dynamic = 'force-dynamic'

// Streams a theme from the media server, which needs a token or key the browser can't have
export async function GET(request: Request) {
  const settings = getSettings()
  const { searchParams } = new URL(request.url)
  const ratingKey = searchParams.get('key') ?? ''

  if (
    !(await canPlayRewind(settings)) ||
    !settings.rewind.isThemeMusicActive ||
    !/^(\d+|[0-9a-f]{32})$/.test(ratingKey) ||
    !isSignedTheme(ratingKey, searchParams.get('sig') ?? '')
  ) {
    return new Response(null, { status: 404 })
  }

  if (settings.connection.mediaServerType === 'jellyfin') {
    return streamJellyfinTheme(settings, ratingKey, request)
  }

  return streamPlexAudio(settings, 'theme', ratingKey, request)
}
