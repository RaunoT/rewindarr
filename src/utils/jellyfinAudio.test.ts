import { DEFAULT_SETTINGS } from '@/utils/constants'
import { cloneDeep } from 'lodash'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getJellyfinThemeUrl, streamJellyfinTheme } from './jellyfinAudio'

const SHOW = 'a'.repeat(32)
const THEME = 'b'.repeat(32)
const fetchMock = vi.fn()

function testSettings() {
  const settings = cloneDeep(DEFAULT_SETTINGS)

  settings.connection.mediaServerType = 'jellyfin'
  settings.connection.jellyfinUrl = 'http://jellyfin:8096'
  settings.connection.jellyfinApiKey = 'key'

  return settings
}

function items(...list: object[]) {
  return Response.json({ Items: list })
}

function stream(id = SHOW) {
  return streamJellyfinTheme(
    testSettings(),
    id,
    new Request('http://localhost/api/rewind/theme'),
  )
}

beforeEach(() => {
  vi.stubEnv('NEXTAUTH_SECRET', 'secret')
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('getJellyfinThemeUrl', () => {
  it('signs a URL only with a key and a Jellyfin ID', () => {
    const settings = testSettings()

    expect(getJellyfinThemeUrl(settings, SHOW)).toMatch(
      `/api/rewind/theme?key=${SHOW}&sig=`,
    )
    expect(getJellyfinThemeUrl(settings, 42)).toBeNull()

    settings.connection.jellyfinApiKey = ''
    expect(getJellyfinThemeUrl(settings, SHOW)).toBeNull()
  })
})

describe('streamJellyfinTheme', () => {
  it('plays the theme video when there is no theme song', async () => {
    fetchMock
      .mockResolvedValueOnce(items())
      .mockResolvedValueOnce(
        items({ Id: THEME, MediaSources: [{ Container: 'mov,mp4,m4a' }] }),
      )
      .mockResolvedValueOnce(new Response('sound'))

    const res = await stream()

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('audio/mp4')
    expect(fetchMock.mock.calls[2][0]).toBe(
      `http://jellyfin:8096/Videos/${THEME}/stream?static=true`,
    )
  })

  it('plays the theme that v picks', async () => {
    const other = 'e'.repeat(32)

    fetchMock
      .mockResolvedValueOnce(items({ Id: THEME }, { Id: other }))
      .mockResolvedValueOnce(new Response('sound'))

    await streamJellyfinTheme(
      testSettings(),
      'd'.repeat(32),
      new Request('http://localhost/api/rewind/theme?v=1'),
    )

    expect(fetchMock.mock.calls[1][0]).toBe(
      `http://jellyfin:8096/Audio/${other}/stream?static=true`,
    )
  })

  it('is not found for an item without either', async () => {
    fetchMock.mockImplementation(async () => items())

    await expect(stream('c'.repeat(32))).resolves.toMatchObject({
      status: 404,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps avoided themes for last', async () => {
    const other = 'e'.repeat(32)
    const MediaSources = [{ Container: 'mp4' }]

    fetchMock
      .mockResolvedValueOnce(items())
      .mockResolvedValueOnce(
        items(
          { Id: THEME, Name: 'Show-ED2-OVER-SPOILER', MediaSources },
          { Id: other, Name: 'Overlord-OP1', MediaSources },
        ),
      )
      .mockResolvedValueOnce(new Response('sound'))

    await stream('f'.repeat(32))

    expect(fetchMock.mock.calls[2][0]).toBe(
      `http://jellyfin:8096/Videos/${other}/stream?static=true`,
    )
  })
})
