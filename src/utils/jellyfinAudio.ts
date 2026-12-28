import { Settings } from '@/types/settings'
import { randomInt } from 'crypto'
import {
  isGatewayError,
  isHostDown,
  markHostDown,
  markHostUp,
} from './hostBackoff'
import { normalizeJellyfinId } from './mediaServer'
import { PLEX_THEME_URL, signAudio } from './plexAudio'
import { passAudio } from './rewindMusic'

type ThemeSource = {
  path: string
  // Null to take the type Jellyfin answers with
  type: string | null
}

type ThemeItem = {
  Id?: string
  Name?: string
  MediaSources?: { Container?: string }[]
}

const JELLYFIN_ID = /^[0-9a-f]{32}$/
// Only how long Jellyfin has to start answering; the song can take longer
const JELLYFIN_TIMEOUT_MS = 10 * 1000
const SOURCE_TTL_MS = 60 * 60 * 1000
const MAX_SOURCES = 500
// The video files browsers can play the sound of as they are
const VIDEO_TYPES: Record<string, string> = {
  mp4: 'audio/mp4',
  m4v: 'audio/mp4',
  mov: 'audio/mp4',
  webm: 'audio/webm',
}
// Browsers ask for parts of the song, each of which would look the item up
const globalForJellyfinAudio = globalThis as unknown as {
  rewindarrJellyfinThemeLists?: Map<
    string,
    { sources: ThemeSource[]; expiresAt: number }
  >
}
const themes = (globalForJellyfinAudio.rewindarrJellyfinThemeLists ??=
  new Map())

// Jellyfin only serves the library with a key
export function canStreamFromJellyfin({ connection }: Settings): boolean {
  return (
    connection.mediaServerType === 'jellyfin' &&
    !!connection.jellyfinUrl &&
    !!connection.jellyfinApiKey
  )
}

// Signed like Plex's, so viewers can only play what their Rewind picked
export function getJellyfinThemeUrl(
  settings: Settings,
  ratingKey: string | number | null | undefined,
): string | null {
  const key = ratingKey ? normalizeJellyfinId(String(ratingKey)) : ''

  if (
    !canStreamFromJellyfin(settings) ||
    !JELLYFIN_ID.test(key) ||
    !process.env.NEXTAUTH_SECRET
  ) {
    return null
  }

  const signature = signAudio('theme', key).toString('base64url')

  return `${PLEX_THEME_URL}?key=${key}&sig=${signature}&v=${randomInt(1_000_000)}`
}

// A redirect isn't followed, as the key would go with it
async function fetchJellyfin(
  settings: Settings,
  path: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response | null> {
  const { jellyfinUrl, jellyfinApiKey } = settings.connection

  if (!jellyfinApiKey || isHostDown(jellyfinUrl)) {
    return null
  }

  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), JELLYFIN_TIMEOUT_MS)

  try {
    const response = await fetch(`${jellyfinUrl}${path}`, {
      headers: {
        ...headers,
        Authorization: `MediaBrowser Token="${jellyfinApiKey}"`,
      },
      redirect: 'manual',
      cache: 'no-store',
      signal: signal
        ? AbortSignal.any([signal, timeout.signal])
        : timeout.signal,
    })

    if (isGatewayError(response.status)) {
      markHostDown(jellyfinUrl)
    } else {
      markHostUp(jellyfinUrl)
    }

    return response
  } catch (error) {
    // A visitor moving on isn't Jellyfin being down
    if (!signal?.aborted) {
      markHostDown(jellyfinUrl)
      console.error(`[JELLYFIN] - Couldn't get ${path}!`, error)
    }

    return null
  } finally {
    clearTimeout(timer)
  }
}

// The item's themes of a kind. Undefined when Jellyfin couldn't say.
async function fetchThemeItems(
  settings: Settings,
  id: string,
  kind: 'ThemeSongs' | 'ThemeVideos',
): Promise<ThemeItem[] | undefined> {
  const response = await fetchJellyfin(
    settings,
    `/Items/${id}/${kind}?fields=MediaSources`,
  )

  if (!response?.ok) {
    await response?.body?.cancel()

    return response?.status === 404 ? [] : undefined
  }

  const data = await response.json().catch(() => null)
  const items: ThemeItem[] = data?.Items ?? []

  return items.filter((item) => getThemeId(item))
}

function getThemeId(item: ThemeItem): string | null {
  const id = item.Id ? normalizeJellyfinId(item.Id) : ''

  return JELLYFIN_ID.test(id) ? id : null
}

function toVideoSource(video: ThemeItem): ThemeSource {
  const id = getThemeId(video)
  // Jellyfin can list several names for one container, like mov,mp4,m4a
  const type = (video.MediaSources?.[0]?.Container ?? '')
    .split(',')
    .map((name) => VIDEO_TYPES[name])
    .find(Boolean)

  // Jellyfin converts the sound of a file browsers can't play
  return type
    ? { path: `/Videos/${id}/stream?static=true`, type }
    : {
        path: `/Audio/${id}/stream.mp3?audioCodec=mp3&audioBitRate=128000`,
        type: 'audio/mpeg',
      }
}

// Themes named with one of these words only play when there is nothing else
function preferThemes(items: ThemeItem[], avoided: string[]): ThemeItem[] {
  if (!avoided.length) return items

  const words = avoided
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  // "ED" also matches ED2 and NCED, but not "Edge"
  const pattern = new RegExp(
    `(^|[^a-z])(nc)?(${words})(\\d+(v\\d+)?)?(?![a-z])`,
    'i',
  )
  const preferred = items.filter((item) => !pattern.test(item.Name ?? ''))

  return preferred.length ? preferred : items
}

// The theme songs, or else the theme videos from the item's backdrops folder
async function findThemeSources(
  settings: Settings,
  id: string,
): Promise<ThemeSource[] | undefined> {
  const songs = await fetchThemeItems(settings, id, 'ThemeSongs')

  if (songs?.length) {
    return songs.map((song) => ({
      path: `/Audio/${getThemeId(song)}/stream?static=true`,
      type: null,
    }))
  }

  const videos = await fetchThemeItems(settings, id, 'ThemeVideos')

  if (videos?.length) {
    return preferThemes(videos, settings.rewind.themeAvoidedWords).map(
      toVideoSource,
    )
  }

  return songs && videos ? [] : undefined
}

async function getThemeSources(
  settings: Settings,
  id: string,
): Promise<ThemeSource[]> {
  const cacheKey = `${settings.connection.jellyfinUrl}|${id}|${settings.rewind.themeAvoidedWords}`
  const cached = themes.get(cacheKey)

  if (cached && cached.expiresAt > Date.now()) {
    return cached.sources
  }

  const sources = await findThemeSources(settings, id)

  // A failed lookup is asked again
  if (sources === undefined) {
    return []
  }

  themes.delete(cacheKey)

  if (themes.size >= MAX_SOURCES) {
    themes.delete(themes.keys().next().value!)
  }

  themes.set(cacheKey, { sources, expiresAt: Date.now() + SOURCE_TTL_MS })

  return sources
}

// One of the item's themes as Jellyfin serves it, passed on with the parts the
// browser asked for. A 404 without one.
export async function streamJellyfinTheme(
  settings: Settings,
  id: string,
  request: Request,
): Promise<Response> {
  const sources =
    canStreamFromJellyfin(settings) && JELLYFIN_ID.test(id)
      ? await getThemeSources(settings, id)
      : []
  const seed = Number(new URL(request.url).searchParams.get('v')) >>> 0
  const source = sources.length ? sources[seed % sources.length] : null
  const range = request.headers.get('range')
  const audio = source
    ? await fetchJellyfin(
        settings,
        source.path,
        range ? { Range: range } : {},
        request.signal,
      )
    : null
  const answered = audio?.headers.get('content-type') ?? ''
  const type =
    source?.type ?? (answered.startsWith('audio/') ? answered : 'audio/mpeg')

  return passAudio(audio, type)
}
