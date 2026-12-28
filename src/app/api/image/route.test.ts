import { Settings } from '@/types/settings'
import { getArtistPictureUrl } from '@/utils/artistPictures'
import { DEFAULT_SETTINGS } from '@/utils/constants'
import getSettings from '@/utils/getSettings'
import { isHostDown } from '@/utils/hostBackoff'
import { searchArtistPicture } from '@/utils/musicPreviewSources'
import { cloneDeep } from 'lodash'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET } from './route'

vi.mock('@/utils/getSettings', () => ({ default: vi.fn() }))
vi.mock('@/utils/musicPreviewSources', () => ({
  searchArtistPicture: vi.fn(),
}))

const fetchMock = vi.fn()

function request(query: Record<string, string>) {
  return new Request(
    `http://localhost/api/image?${new URLSearchParams(query).toString()}`,
  )
}

function image(body = 'png', headers: Record<string, string> = {}) {
  return new Response(body, {
    headers: { 'content-type': 'image/png', ...headers },
  })
}

function redirect(location: string) {
  return new Response(null, { status: 302, headers: { location } })
}

beforeEach(() => {
  const settings: Settings = cloneDeep(DEFAULT_SETTINGS)

  settings.connection.tautulliUrl = 'http://tautulli:8181'
  settings.connection.tautulliApiKey = 'key'
  vi.mocked(getSettings).mockReturnValue(settings)
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})

  const { rewindarrDownServices } = globalThis as {
    rewindarrDownServices?: Map<string, unknown>
  }

  // A host a test left down would skip the next test's images
  rewindarrDownServices?.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fetchMock.mockReset()
})

describe('GET /api/image', () => {
  it('serves Plex artwork through Tautulli', async () => {
    fetchMock.mockResolvedValue(image())

    const res = await GET(request({ img: '/library/metadata/1/thumb/2' }))

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('png')
    expect(String(fetchMock.mock.calls[0][0])).toContain('cmd=pms_image_proxy')
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
  })

  describe("an artist's picture", () => {
    const PICTURE =
      'https://cdn-images.dzcdn.net/images/artist/abc/500x500-000000-80-0-0.jpg'

    function artistRequest(name: string) {
      vi.stubEnv('NEXTAUTH_SECRET', 'secret')

      return new Request(`http://localhost${getArtistPictureUrl(name)}`)
    }

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it("serves Deezer's picture of a signed artist", async () => {
      vi.mocked(searchArtistPicture).mockResolvedValue(PICTURE)
      fetchMock.mockResolvedValue(image())

      const res = await GET(artistRequest('Proxy Artist'))

      expect(res.status).toBe(200)
      expect(fetchMock.mock.calls[0][0]).toBe(PICTURE)
    })

    it('answers 404 for an artist Deezer has no picture of', async () => {
      vi.mocked(searchArtistPicture).mockResolvedValue(null)

      const res = await GET(artistRequest('Pictureless Artist'))

      expect(res.status).toBe(404)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("doesn't search for an artist it didn't sign", async () => {
      vi.stubEnv('NEXTAUTH_SECRET', 'secret')

      const res = await GET(request({ artist: 'Anyone', sig: 'forged' }))

      expect(res.status).toBe(400)
      expect(searchArtistPicture).not.toHaveBeenCalled()
    })
  })

  it('refuses paths outside the artwork', async () => {
    const res = await GET(
      request({ img: '/photo/:/transcode?url=https://attacker.example/x' }),
    )

    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('follows allowed redirects and stops at others', async () => {
    fetchMock
      .mockResolvedValueOnce(redirect('https://secure.gravatar.com/avatar/a'))
      .mockResolvedValueOnce(redirect('https://attacker.example/x.png'))

    const res = await GET(
      request({ url: 'https://plex.tv/users/abc/avatar?c=1' }),
    )

    expect(res.status).toBe(400)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('attacker.example'),
    )
  })

  it('follows plex.tv to an uploaded avatar', async () => {
    fetchMock
      .mockResolvedValueOnce(
        redirect(
          'https://assets.plex.tv/avatars/0123456789abcdef0123456789abcdef01234567.?1700000000',
        ),
      )
      .mockResolvedValueOnce(image())

    const res = await GET(
      request({ url: 'https://plex.tv/users/abc/avatar?c=1' }),
    )

    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("follows Tautulli's own redirect to HTTPS", async () => {
    fetchMock
      .mockResolvedValueOnce(redirect('https://tautulli:8181/api/v2?x=1'))
      .mockResolvedValueOnce(image())

    const res = await GET(request({ img: '/library/metadata/1/thumb' }))

    expect(res.status).toBe(200)
  })

  it('gives up after a few redirects', async () => {
    fetchMock.mockImplementation(async () =>
      redirect('https://plex.tv/users/abc/avatar'),
    )

    const res = await GET(request({ url: 'https://plex.tv/users/abc/avatar' }))

    expect(res.status).toBe(400)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('caches an empty response for a generated Plex avatar', async () => {
    fetchMock
      .mockResolvedValueOnce(
        redirect('https://i0.wp.com/plex.tv/avatars/CC9476/57/3?ssl=1'),
      )
      .mockResolvedValueOnce(image())

    const res = await GET(request({ url: 'https://plex.tv/users/abc/avatar' }))

    expect(res.status).toBe(204)
    expect(res.headers.get('cache-control')).toBe('private, max-age=86400')
    expect(await res.text()).toBe('')
  })

  it('returns 400 without backing off on a malformed redirect Location header', async () => {
    const cancel = vi.fn(async () => {})
    const badRedirect = redirect('http://[invalid')

    Object.defineProperty(badRedirect, 'body', { value: { cancel } })
    fetchMock.mockResolvedValueOnce(badRedirect)

    const res = await GET(request({ url: 'https://plex.tv/users/abc/avatar' }))

    expect(res.status).toBe(400)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(isHostDown('https://plex.tv (images)')).toBe(false)
  })

  it('cancels the upstream body on non-OK and rejected responses', async () => {
    const cancel = vi.fn(async () => {})
    const html = new Response('<html>', {
      headers: { 'content-type': 'text/html' },
    })

    Object.defineProperty(html, 'body', { value: { cancel } })
    fetchMock.mockResolvedValueOnce(html)

    expect(
      (await GET(request({ img: '/library/metadata/1/thumb' }))).status,
    ).toBe(502)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('refuses responses that are not images or are too large', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    )

    expect(
      (await GET(request({ img: '/library/metadata/1/thumb' }))).status,
    ).toBe(502)

    fetchMock.mockResolvedValueOnce(
      image('png', { 'content-length': String(11 * 1024 * 1024) }),
    )

    expect(
      (await GET(request({ img: '/library/metadata/1/thumb' }))).status,
    ).toBe(502)
  })

  it('passes on upstream errors', async () => {
    fetchMock.mockResolvedValue(new Response('missing', { status: 404 }))

    const res = await GET(request({ img: '/library/metadata/1/thumb' }))

    expect(res.status).toBe(404)
  })

  describe('while an image host is down', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('skips its images without touching the API on the same host', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))

      expect(
        (await GET(request({ img: '/library/metadata/1/thumb' }))).status,
      ).toBe(500)
      expect(
        (await GET(request({ img: '/library/metadata/2/thumb' }))).status,
      ).toBe(503)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(isHostDown('http://tautulli:8181')).toBe(false)

      // After a while, the next image tries again
      vi.advanceTimersByTime(30 * 1000)
      fetchMock.mockImplementation(async () => image())

      expect(
        (await GET(request({ img: '/library/metadata/2/thumb' }))).status,
      ).toBe(200)
      expect(
        (await GET(request({ img: '/library/metadata/3/thumb' }))).status,
      ).toBe(200)
    })

    it('does not skip anything after a gateway error, which can be about one image', async () => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 502 }))

      expect(
        (await GET(request({ img: '/library/metadata/1/thumb' }))).status,
      ).toBe(502)

      fetchMock.mockResolvedValue(image())

      expect(
        (await GET(request({ img: '/library/metadata/2/thumb' }))).status,
      ).toBe(200)
      expect(isHostDown('http://tautulli:8181')).toBe(false)
    })
  })
})
