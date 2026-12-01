import { UserRewind } from '@/types/rewind'
import { ItemRow } from '@/types/statsSource'
import { getImageProxyUrl } from '@/utils/imageProxy'

function toLinear(channel: number) {
  const value = channel / 255

  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

// WCAG's relative luminance of an sRGB colour, its channels from 0 to 255
export function getLuminance(red: number, green: number, blue: number) {
  return (
    0.2126 * toLinear(red) + 0.7152 * toLinear(green) + 0.0722 * toLinear(blue)
  )
}

// The brightest the art may get: the dimmest text over it, the playtime
// share's neutral-400, keeps WCAG AA's contrast of 4.5:1
const MAX_ART_LUMINANCE = (getLuminance(161, 161, 161) + 0.05) / 4.5 - 0.05

function getBrightest(pixels: ArrayLike<number>, scale: number) {
  let brightest = 0

  for (let i = 0; i < pixels.length; i += 4) {
    brightest = Math.max(
      brightest,
      getLuminance(
        pixels[i] * scale,
        pixels[i + 1] * scale,
        pixels[i + 2] * scale,
      ),
    )
  }

  return brightest
}

// How much black, from 0 to 1, goes over art with these RGBA pixels, so its
// brightest pixel keeps the text readable. Blurring only averages pixels, so
// the blurred art is no brighter. Dark art is dimmed less, or not at all.
export function getArtDimming(pixels: ArrayLike<number>): number {
  if (getBrightest(pixels, 1) <= MAX_ART_LUMINANCE) {
    return 0
  }

  // The brightest scale that stays under the limit, to well within a percent
  let low = 0
  let high = 1

  for (let i = 0; i < 12; i++) {
    const middle = (low + high) / 2

    if (getBrightest(pixels, middle) <= MAX_ART_LUMINANCE) {
      low = middle
    } else {
      high = middle
    }
  }

  return 1 - low
}

// For when the art can't be measured
export const WHITE_ART_DIMMING = getArtDimming([255, 255, 255, 255])

// A 3-pass box blur of radius r has variance r(r + 1), matching a Gaussian
// blur with standard deviation sigma
export function getBlurRadius(sigma: number): number {
  if (!Number.isFinite(sigma) || sigma <= 0) {
    return 0
  }

  return Math.max(1, Math.round(Math.sqrt(sigma * sigma + 0.25) - 0.5))
}

function boxBlurHorizontal(
  source: Uint8ClampedArray,
  target: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
) {
  const windowSize = radius * 2 + 1
  const stride = width * 4

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride

    let r = 0
    let g = 0
    let b = 0
    let a = 0

    for (let k = -radius; k <= radius; k++) {
      const clampedX = Math.min(Math.max(k, 0), width - 1)
      const index = rowOffset + clampedX * 4

      r += source[index]
      g += source[index + 1]
      b += source[index + 2]
      a += source[index + 3]
    }

    for (let x = 0; x < width; x++) {
      const outIndex = rowOffset + x * 4

      target[outIndex] = Math.round(r / windowSize)
      target[outIndex + 1] = Math.round(g / windowSize)
      target[outIndex + 2] = Math.round(b / windowSize)
      target[outIndex + 3] = Math.round(a / windowSize)

      if (x + 1 < width) {
        const removeIndex = rowOffset + Math.max(x - radius, 0) * 4
        const addIndex = rowOffset + Math.min(x + radius + 1, width - 1) * 4

        r += source[addIndex] - source[removeIndex]
        g += source[addIndex + 1] - source[removeIndex + 1]
        b += source[addIndex + 2] - source[removeIndex + 2]
        a += source[addIndex + 3] - source[removeIndex + 3]
      }
    }
  }
}

function boxBlurVertical(
  source: Uint8ClampedArray,
  target: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
) {
  const windowSize = radius * 2 + 1
  const stride = width * 4

  for (let x = 0; x < width; x++) {
    const colOffset = x * 4

    let r = 0
    let g = 0
    let b = 0
    let a = 0

    for (let k = -radius; k <= radius; k++) {
      const clampedY = Math.min(Math.max(k, 0), height - 1)
      const index = clampedY * stride + colOffset

      r += source[index]
      g += source[index + 1]
      b += source[index + 2]
      a += source[index + 3]
    }

    for (let y = 0; y < height; y++) {
      const outIndex = y * stride + colOffset

      target[outIndex] = Math.round(r / windowSize)
      target[outIndex + 1] = Math.round(g / windowSize)
      target[outIndex + 2] = Math.round(b / windowSize)
      target[outIndex + 3] = Math.round(a / windowSize)

      if (y + 1 < height) {
        const removeIndex = Math.max(y - radius, 0) * stride + colOffset
        const addIndex =
          Math.min(y + radius + 1, height - 1) * stride + colOffset

        r += source[addIndex] - source[removeIndex]
        g += source[addIndex + 1] - source[removeIndex + 1]
        b += source[addIndex + 2] - source[removeIndex + 2]
        a += source[addIndex + 3] - source[removeIndex + 3]
      }
    }
  }
}

// Multi-pass separable box blur with clamped edges, keeping edge colours from
// fading toward black or transparent
export function blurPixels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
  passes = 3,
): void {
  const r = Math.floor(radius)

  if (r <= 0 || width <= 0 || height <= 0 || passes <= 0) {
    return
  }

  const scratch = new Uint8ClampedArray(pixels.length)

  for (let pass = 0; pass < passes; pass++) {
    boxBlurHorizontal(pixels, scratch, width, height, r)
    boxBlurVertical(scratch, pixels, width, height, r)
  }
}

type Size = {
  width: number
  height: number
}

// The part of the art a card shows, in the art's own pixels. The art covers
// the card from the middle, scaled up by `scale`, and its blur reaches three
// times its radius into the part that's cut off.
export function getVisibleArea(
  art: Size,
  card: Size,
  scale: number,
  blur: number,
) {
  const cover = Math.max(card.width / art.width, card.height / art.height)
  const reach = blur * 3
  const width = Math.min(art.width, (card.width / scale + reach * 2) / cover)
  const height = Math.min(art.height, (card.height / scale + reach * 2) / cover)

  return {
    x: (art.width - width) / 2,
    y: (art.height - height) / 2,
    width,
    height,
  }
}

function getPoster(item: ItemRow) {
  if (!item.thumb) {
    return undefined
  }

  return item.thumb.startsWith('https://image.tmdb.org')
    ? item.thumb
    : getImageProxyUrl(item.thumb)
}

// The artist of the music story's top track, when they're among the top
// artists, or the top artist
function getMusicTitle({ audio }: UserRewind) {
  const artist = audio.topTrack?.artist

  return audio.top.find(({ title }) => title === artist) ?? audio.top[0]
}

function getStoryTitle(
  id: string,
  userRewind: UserRewind,
): ItemRow | null | undefined {
  const { titleMoments, moments, social, firstPlay } = userRewind

  switch (id) {
    case 'shows':
      return userRewind.shows.top[0]
    case 'movies':
      return userRewind.movies.top[0]
    case 'audio':
      return getMusicTitle(userRewind)
    case 'comfort_watch':
      return titleMoments.comfortWatch?.item
    case 'time_travel':
      return titleMoments.timeTravel?.oldest.item
    case 'discoveries':
      return titleMoments.discoveries?.top?.item
    case 'binge':
      return moments.binge?.item
    case 'only_you':
      return social.onlyYou?.item.data
    case 'requests_reach':
      return social.requestsReach?.item.data
    // The movie comes first in the story
    case 'server_year':
      return (social.serverYear?.movie ?? social.serverYear?.show)?.data
    case 'first_play':
      return firstPlay?.item?.data
    default:
      return null
  }
}

// The art behind a story about one title, tried in turn: TMDB's backdrop,
// then the posters. Empty for the stories that aren't about one.
export function getStoryArt(id: string, userRewind: UserRewind): string[] {
  const item = getStoryTitle(id, userRewind)

  if (!item) {
    return []
  }

  return [
    ...new Set(
      [item.tmdb_backdrop, getPoster(item), item.fallback_poster].filter(
        (src): src is string => !!src,
      ),
    ),
  ]
}
