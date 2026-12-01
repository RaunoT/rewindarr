import { UserRewind } from '@/types/rewind'
import { ItemRow } from '@/types/statsSource'
import { describe, expect, it } from 'vitest'
import {
  blurPixels,
  getArtDimming,
  getBlurRadius,
  getLuminance,
  getStoryArt,
  getVisibleArea,
  renderBackdropFrame,
  WHITE_ART_DIMMING,
} from './storyArt'

const BACKDROP = 'https://image.tmdb.org/t/p/w300/backdrop.jpg'
const TMDB_POSTER = 'https://image.tmdb.org/t/p/w300//poster.jpg'

function item(overrides: Partial<ItemRow> = {}): ItemRow {
  return {
    title: 'Dark',
    thumb: '',
    fallback_poster: null,
    tmdb_backdrop: null,
    ...overrides,
  } as ItemRow
}

// Only what the art is picked from
function rewind(overrides: Record<string, unknown> = {}): UserRewind {
  return {
    shows: { top: [] },
    movies: { top: [] },
    audio: { top: [], topTrack: null },
    titleMoments: {
      comfortWatch: null,
      timeTravel: null,
      discoveries: null,
      gaveUp: null,
    },
    moments: { monthly: null, binge: null, biggestDay: null, streak: null },
    social: { onlyYou: null, requestsReach: null, serverYear: null },
    firstPlay: null,
    ...overrides,
  } as unknown as UserRewind
}

// The text over the art: the statements, the stats, the titles' details and
// the playtime share's grey
const TEXT_COLORS = [
  [245, 245, 245],
  [229, 160, 13],
  [212, 212, 212],
  [161, 161, 161],
]

function getContrast(foreground: number[], background: number[]) {
  const [lighter, darker] = [
    getLuminance(foreground[0], foreground[1], foreground[2]),
    getLuminance(background[0], background[1], background[2]),
  ].sort((a, b) => b - a)

  return (lighter + 0.05) / (darker + 0.05)
}

// RGBA pixels, all opaque
function pixels(...colors: number[][]) {
  return colors.flatMap((color) => [...color, 255])
}

// The lowest contrast of any text over any of the pixels, once dimmed
function getLowestContrast(colors: number[][]) {
  const scale = 1 - getArtDimming(pixels(...colors))

  return Math.min(
    ...colors.flatMap((color) => {
      const dimmed = color.map((channel) => channel * scale)

      return TEXT_COLORS.map((text) => getContrast(text, dimmed))
    }),
  )
}

describe('getStoryArt', () => {
  it("tries TMDB's backdrop, then the posters", () => {
    const top = item({
      thumb: '/library/metadata/1/thumb/2',
      tmdb_backdrop: BACKDROP,
      fallback_poster: TMDB_POSTER,
    })
    const userRewind = rewind({ shows: { top: [top] } })

    expect(getStoryArt('shows', userRewind)).toEqual([
      BACKDROP,
      '/api/image?img=%2Flibrary%2Fmetadata%2F1%2Fthumb%2F2&width=300',
      TMDB_POSTER,
    ])
  })

  it('tries a poster from TMDB once, as it is', () => {
    const top = item({ thumb: TMDB_POSTER, fallback_poster: TMDB_POSTER })
    const userRewind = rewind({ movies: { top: [top] } })

    expect(getStoryArt('movies', userRewind)).toEqual([TMDB_POSTER])
  })

  it('has none for a title without pictures', () => {
    const userRewind = rewind({ movies: { top: [item()] } })

    expect(getStoryArt('movies', userRewind)).toEqual([])
  })

  it("has none for a story that isn't about one title", () => {
    const top = item({ tmdb_backdrop: BACKDROP })
    const userRewind = rewind({ shows: { top: [top] } })

    for (const id of ['welcome', 'shows_top', 'shows_genres', 'goodbye']) {
      expect(getStoryArt(id, userRewind)).toEqual([])
    }
  })

  it('has none for discoveries that only show their counts', () => {
    const userRewind = rewind({
      titleMoments: {
        discoveries: { shows: 2, artists: 0, top: null, after: ['Severance'] },
      },
    })

    expect(getStoryArt('discoveries', userRewind)).toEqual([])
  })

  const title = item({ tmdb_backdrop: BACKDROP })

  it.each<[string, Record<string, unknown>]>([
    ['comfort_watch', { titleMoments: { comfortWatch: { item: title } } }],
    [
      'time_travel',
      { titleMoments: { timeTravel: { oldest: { item: title } } } },
    ],
    [
      'discoveries',
      { titleMoments: { discoveries: { top: { item: title } } } },
    ],
    ['binge', { moments: { binge: { item: title } } }],
    ['only_you', { social: { onlyYou: { item: { data: title } } } }],
    [
      'requests_reach',
      { social: { requestsReach: { item: { data: title } } } },
    ],
    ['first_play', { firstPlay: { item: { data: title } } }],
  ])('shows the title of the %s story', (id, overrides) => {
    expect(getStoryArt(id, rewind(overrides))).toEqual([BACKDROP])
  })

  it('shows the artist of the top track', () => {
    const royksopp = item({
      title: 'Röyksopp',
      thumb: '/library/metadata/1/thumb/1',
    })
    const robyn = item({ title: 'Robyn', thumb: '/library/metadata/2/thumb/1' })
    const userRewind = rewind({
      audio: {
        top: [royksopp, robyn],
        topTrack: { title: 'Dancing On My Own', artist: 'Robyn' },
      },
    })

    expect(getStoryArt('audio', userRewind)).toEqual([
      '/api/image?img=%2Flibrary%2Fmetadata%2F2%2Fthumb%2F1&width=300',
    ])
  })

  it("shows the top artist when the top track's isn't among them", () => {
    const royksopp = item({
      title: 'Röyksopp',
      thumb: '/library/metadata/1/thumb/1',
    })
    const userRewind = rewind({
      audio: {
        top: [royksopp],
        topTrack: { title: 'Hard To Get', artist: null },
      },
    })

    expect(getStoryArt('audio', userRewind)).toEqual([
      '/api/image?img=%2Flibrary%2Fmetadata%2F1%2Fthumb%2F1&width=300',
    ])
  })

  it("shows the server's top movie, or its top show without one", () => {
    const movie = { data: item({ tmdb_backdrop: BACKDROP }) }
    const show = { data: item({ tmdb_backdrop: `${BACKDROP}?show` }) }
    const withMovie = rewind({ social: { serverYear: { movie, show } } })
    const withoutMovie = rewind({
      social: { serverYear: { movie: null, show } },
    })

    expect(getStoryArt('server_year', withMovie)).toEqual([BACKDROP])
    expect(getStoryArt('server_year', withoutMovie)).toEqual([
      `${BACKDROP}?show`,
    ])
  })
})

describe('getLuminance', () => {
  it("matches WCAG's", () => {
    expect(getLuminance(255, 255, 255)).toBeCloseTo(1)
    expect(getLuminance(0, 0, 0)).toBe(0)
    expect(getLuminance(119, 119, 119)).toBeCloseTo(0.1845, 4)
  })
})

describe('getArtDimming', () => {
  it('leaves dark art as it is', () => {
    expect(getArtDimming(pixels([0, 0, 0], [20, 30, 40]))).toBe(0)
  })

  it.each<[string, number[][]]>([
    ['white', [[255, 255, 255]]],
    ['grey', [[128, 128, 128]]],
    ['red', [[255, 0, 0]]],
    ['blue', [[0, 0, 255]]],
    [
      'a dark scene with a bright sky',
      [
        [10, 15, 20],
        [200, 220, 255],
      ],
    ],
  ])('keeps the text at WCAG AA over %s art', (_, colors) => {
    expect(getLowestContrast(colors)).toBeGreaterThanOrEqual(4.5)
  })

  it('dims no more than it needs to', () => {
    expect(getLowestContrast([[255, 255, 255]])).toBeLessThan(4.6)
  })

  it('dims art by its brightest part', () => {
    const white = getArtDimming(pixels([255, 255, 255]))

    expect(getArtDimming(pixels([0, 0, 0], [255, 255, 255]))).toBe(white)
    expect(getArtDimming(pixels([128, 128, 128]))).toBeLessThan(white)
  })

  it('dims blue less than white, as it looks darker', () => {
    expect(getArtDimming(pixels([0, 0, 255]))).toBeLessThan(
      getArtDimming(pixels([255, 255, 255])),
    )
  })

  it('dims unmeasured art as if it were white', () => {
    expect(WHITE_ART_DIMMING).toBe(getArtDimming(pixels([255, 255, 255])))
  })

  it('keeps 8-bit quantized output at least 4.5:1 for white art', () => {
    const quantized = Math.round(255 * (1 - WHITE_ART_DIMMING))

    expect(
      getContrast([161, 161, 161], [quantized, quantized, quantized]),
    ).toBeGreaterThanOrEqual(4.5)
  })
})

describe('getVisibleArea', () => {
  const ART = { width: 80, height: 45 }

  it('takes the middle of a wide backdrop in a tall card', () => {
    const area = getVisibleArea(
      { width: 1600, height: 900 },
      { width: 400, height: 800 },
      1.5,
      40,
    )

    // Covering the card's height, a pixel of the card is 900 / 800 of the
    // art's. What shows is 400 / 1.5 by 800 / 1.5, and the blur reaches 120
    // further on each side.
    expect(area.width).toBeCloseTo(((400 / 1.5 + 240) * 900) / 800)
    expect(area.height).toBeCloseTo(((800 / 1.5 + 240) * 900) / 800)
    expect(area.x).toBeCloseTo((1600 - area.width) / 2)
    expect(area.y).toBeCloseTo((900 - area.height) / 2)
  })

  it('takes all of the art when the blur reaches its edges', () => {
    const area = getVisibleArea(ART, { width: 160, height: 90 }, 1.5, 40)

    expect(area).toEqual({ x: 0, y: 0, ...ART })
  })

  it('takes all of the art before the card has a size', () => {
    const area = getVisibleArea(ART, { width: 0, height: 0 }, 1.5, 40)

    expect(area).toEqual({ x: 0, y: 0, ...ART })
  })
})

describe('getBlurRadius', () => {
  it('returns 0 for non-positive or invalid sigma values', () => {
    expect(getBlurRadius(0)).toBe(0)
    expect(getBlurRadius(-3)).toBe(0)
    expect(getBlurRadius(Number.NaN)).toBe(0)
  })

  it('returns at least 1 for small positive sigma values', () => {
    expect(getBlurRadius(0.2)).toBe(1)
    expect(getBlurRadius(1)).toBe(1)
  })

  it('picks a box radius whose 3-pass variance matches sigma^2', () => {
    for (const sigma of [4, 9, 15]) {
      const r = getBlurRadius(sigma)
      const variance = r * (r + 1)

      expect(Math.abs(Math.sqrt(variance) - sigma)).toBeLessThan(0.6)
    }
  })
})

describe('blurPixels', () => {
  it('leaves a uniform colour unchanged with clamped edges', () => {
    const data = new Uint8ClampedArray(4 * 4 * 4)

    for (let i = 0; i < data.length; i += 4) {
      data[i] = 120
      data[i + 1] = 45
      data[i + 2] = 200
      data[i + 3] = 255
    }

    const expected = new Uint8ClampedArray(data)

    blurPixels(data, 4, 4, 3)

    expect(data).toEqual(expected)
  })

  it('smoothly blends a sharp black-and-white split while clamping outer edges', () => {
    const width = 8
    const height = 2
    const data = new Uint8ClampedArray(width * height * 4)

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4
        const value = x < 4 ? 0 : 255

        data[i] = value
        data[i + 1] = value
        data[i + 2] = value
        data[i + 3] = 255
      }
    }

    blurPixels(data, width, height, 2)

    const row = Array.from({ length: width }, (_, x) => data[x * 4])

    // Monotonically transitions from dark left to bright right
    for (let x = 1; x < width; x++) {
      expect(row[x]).toBeGreaterThanOrEqual(row[x - 1])
    }

    // Center boundary is blended, and alpha stays 255 everywhere
    expect(row[3]).toBeGreaterThan(0)
    expect(row[3]).toBeLessThan(128)
    expect(row[4]).toBeGreaterThan(128)
    expect(row[4]).toBeLessThan(255)
    expect(data.filter((_, i) => i % 4 === 3).every((a) => a === 255)).toBe(
      true,
    )
  })

  it('handles 1x1 dimensions and radii larger than the image without errors', () => {
    const single = new Uint8ClampedArray([10, 20, 30, 255])

    blurPixels(single, 1, 1, 10)
    expect(single).toEqual(new Uint8ClampedArray([10, 20, 30, 255]))

    const two = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255])

    blurPixels(two, 2, 1, 8)
    expect(two.every((v) => Number.isFinite(v))).toBe(true)
    expect(two[0]).toBeGreaterThan(0)
    expect(two[4]).toBeLessThan(255)
  })

  it('smoothly blends a vertical black-and-white split from top to bottom', () => {
    const width = 2
    const height = 8
    const data = new Uint8ClampedArray(width * height * 4)

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4
        const value = y < 4 ? 0 : 255

        data[i] = value
        data[i + 1] = value
        data[i + 2] = value
        data[i + 3] = 255
      }
    }

    blurPixels(data, width, height, 2)

    const col = Array.from({ length: height }, (_, y) => data[y * width * 4])

    for (let y = 1; y < height; y++) {
      expect(col[y]).toBeGreaterThanOrEqual(col[y - 1])
    }

    expect(col[3]).toBeGreaterThan(0)
    expect(col[3]).toBeLessThan(128)
    expect(col[4]).toBeGreaterThan(128)
    expect(col[4]).toBeLessThan(255)
  })

  it('premultiplies alpha so transparent black does not cast dark halos onto coloured edges', () => {
    const width = 6
    const height = 1
    const data = new Uint8ClampedArray(width * height * 4)

    for (let x = 0; x < width; x++) {
      const i = x * 4

      if (x >= 3) {
        data[i] = 255
        data[i + 3] = 255
      }
    }

    blurPixels(data, width, height, 1)

    for (let x = 0; x < width; x++) {
      const i = x * 4

      if (data[i + 3] > 0) {
        expect(data[i]).toBe(255)
        expect(data[i + 1]).toBe(0)
        expect(data[i + 2]).toBe(0)
      }
    }
  })

  it('is a no-op when radius is non-positive', () => {
    const data = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255])
    const copy = new Uint8ClampedArray(data)

    blurPixels(data, 2, 1, 0)
    blurPixels(data, 2, 1, -2)

    expect(data).toEqual(copy)
  })
})

describe('renderBackdropFrame', () => {
  function makeMockCanvas(
    samplePixel: (
      x: number,
      y: number,
      draw: { x: number; y: number; width: number; height: number },
    ) => [number, number, number, number],
    {
      throwOnRead = false,
      noContext = false,
    }: { throwOnRead?: boolean; noContext?: boolean } = {},
  ) {
    return () => {
      let draw = { x: 0, y: 0, width: 1, height: 1 }

      const canvas = {
        width: 0,
        height: 0,
        getContext: () =>
          noContext
            ? null
            : {
                imageSmoothingQuality: 'low',
                drawImage: (
                  _image: unknown,
                  x: number,
                  y: number,
                  width: number,
                  height: number,
                ) => {
                  draw = { x, y, width, height }
                },
                getImageData: (
                  _x: number,
                  _y: number,
                  w: number,
                  h: number,
                ) => {
                  if (throwOnRead) {
                    throw new DOMException('Tainted canvas', 'SecurityError')
                  }

                  const data = new Uint8ClampedArray(w * h * 4)

                  for (let py = 0; py < h; py++) {
                    for (let px = 0; px < w; px++) {
                      const [r, g, b, a] = samplePixel(px, py, draw)
                      const idx = (py * w + px) * 4

                      data[idx] = r
                      data[idx + 1] = g
                      data[idx + 2] = b
                      data[idx + 3] = a
                    }
                  }

                  return { width: w, height: h, data } as ImageData
                },
              },
      }

      return canvas as unknown as HTMLCanvasElement
    }
  }

  it('computes dimming from the finished cropped frame and reflects brighter crops on resize', () => {
    const image = { naturalWidth: 1600, naturalHeight: 900 }
    // Bright white edge strip (normalizedX >= 0.70) falls outside the centered
    // portrait crop (400x800) but enters the wider landscape crop (800x400).
    const createCanvas = makeMockCanvas((px, _py, draw) => {
      const normalizedX = (px - draw.x) / draw.width

      return normalizedX >= 0.7 ? [255, 255, 255, 255] : [10, 15, 20, 255]
    })
    const portrait = renderBackdropFrame(image, 400, 800, createCanvas)
    const landscape = renderBackdropFrame(image, 800, 400, createCanvas)

    expect(portrait).not.toBeNull()
    expect(landscape).not.toBeNull()
    expect(portrait!.dimming).toBe(0)
    expect(landscape!.dimming).toBeGreaterThan(0.4)
  })

  it('returns null when canvas context is unavailable or tainted by CORS', () => {
    const image = { naturalWidth: 400, naturalHeight: 300 }

    expect(
      renderBackdropFrame(
        image,
        400,
        800,
        makeMockCanvas(() => [0, 0, 0, 255], { throwOnRead: true }),
      ),
    ).toBeNull()

    expect(
      renderBackdropFrame(
        image,
        400,
        800,
        makeMockCanvas(() => [0, 0, 0, 255], { noContext: true }),
      ),
    ).toBeNull()
  })
})
