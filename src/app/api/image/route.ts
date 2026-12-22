import { Settings } from '@/types/settings'
import { getArtistPicture, isSignedArtist } from '@/utils/artistPictures'
import getSettings from '@/utils/getSettings'
import { isHostDown, markHostDown, markHostUp } from '@/utils/hostBackoff'
import { getUpstreamImageUrl, isAllowedRedirect } from '@/utils/imageUpstream'

const UPSTREAM_TIMEOUT = 15 * 1000
const MAX_REDIRECTS = 3
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
// Plex redirects accounts without a photo to a generated coloured letter.
const PLEX_DEFAULT_AVATAR = /plex\.tv\/avatars\/[0-9a-f]{6}\//i

type UpstreamImage = {
  response: Response
  url: string
}

// Redirects are followed by hand, so each hop is checked against the same
// allowlist as the first request.
async function fetchImage(
  url: string,
  settings: Settings,
  signal: AbortSignal,
): Promise<UpstreamImage | null> {
  let currentUrl = url

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetch(currentUrl, { redirect: 'manual', signal })
    const location = response.headers.get('location')

    if (response.status < 300 || response.status >= 400 || !location) {
      return { response, url: currentUrl }
    }

    const parsedUrl = URL.parse(location, currentUrl)

    await response.body?.cancel()

    if (!parsedUrl) {
      return null
    }

    const nextUrl = parsedUrl.toString()

    if (!isAllowedRedirect(nextUrl, currentUrl, settings)) {
      // Only the host: the first request's URL carries Tautulli's API key.
      console.warn(
        `[IMAGE PROXY] - Not following a redirect to ${parsedUrl.host}.`,
      )

      return null
    }

    currentUrl = nextUrl
  }

  return null
}

function limitSize(maxBytes: number) {
  let size = 0

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength

      if (size > maxBytes) {
        controller.error(new Error('Image is too large'))

        return
      }

      controller.enqueue(chunk)
    },
  })
}

// No session check: next/image requests this route internally without the
// visitor's cookies. What can be fetched is limited by the allowlists in
// imageUpstream.
export async function GET(request: Request) {
  const settings = getSettings()
  const { searchParams } = new URL(request.url)
  const artist = searchParams.get('artist')

  if (
    artist !== null &&
    !isSignedArtist(artist, searchParams.get('sig') ?? '')
  ) {
    return new Response('[IMAGE PROXY] - Image not allowed', { status: 400 })
  }

  // An artist's picture is only searched for once the media server's fails
  const upstreamUrl =
    artist === null
      ? getUpstreamImageUrl(searchParams, settings)
      : await getArtistPicture(artist)

  if (!upstreamUrl) {
    return artist === null
      ? new Response('[IMAGE PROXY] - Image not allowed', { status: 400 })
      : new Response('[IMAGE PROXY] - No picture found', { status: 404 })
  }

  // Kept apart from the API on the same host, which an image failing says
  // nothing about
  const imageHost = `${new URL(upstreamUrl).origin} (images)`

  if (isHostDown(imageHost)) {
    return new Response('[IMAGE PROXY] - The image host is down', {
      status: 503,
    })
  }

  let image: UpstreamImage | null = null

  try {
    image = await fetchImage(
      upstreamUrl,
      settings,
      AbortSignal.timeout(UPSTREAM_TIMEOUT),
    )

    if (!image) {
      return new Response('[IMAGE PROXY] - Image not allowed', { status: 400 })
    }

    markHostUp(imageHost)

    const { response, url } = image

    if (PLEX_DEFAULT_AVATAR.test(url)) {
      await response.body?.cancel()

      // An empty image triggers the avatar's initials fallback. Cache it so
      // browsers do not repeatedly request the same missing picture.
      return new Response(null, {
        status: 204,
        headers: { 'Cache-Control': 'private, max-age=86400' },
      })
    }

    const contentType = response.headers.get('content-type') || ''
    const contentLength = Number(response.headers.get('content-length'))

    if (
      !response.ok ||
      !response.body ||
      !contentType.startsWith('image/') ||
      contentLength > MAX_IMAGE_BYTES
    ) {
      await response.body?.cancel()

      return new Response('[IMAGE PROXY] - Failed to fetch the image', {
        status: response.ok ? 502 : response.status,
      })
    }

    return new Response(response.body.pipeThrough(limitSize(MAX_IMAGE_BYTES)), {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    // Only a host that doesn't answer at all, as a gateway error can be about
    // one image. Its root isn't asked whether it's back: the next image tries.
    if (!image) {
      markHostDown(imageHost, { probe: false })
    }

    console.error('[IMAGE PROXY] - Error fetching the image!', error)

    return new Response('[IMAGE PROXY] - An error occurred', { status: 500 })
  }
}
