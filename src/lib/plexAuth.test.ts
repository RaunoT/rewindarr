import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPlexAuthUrl, getPlexAuthToken } from './plexAuth'

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const storage = new Map<string, string>()
const fetchMock = vi.fn()

function stubOrigin(origin: string) {
  vi.stubGlobal('window', { location: { origin } })
}

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value)
    },
  })
  vi.stubGlobal('fetch', fetchMock)
  stubOrigin('https://rewind.example')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fetchMock.mockReset()
})

describe('createPlexAuthUrl', () => {
  it('generates a UUIDv4 client ID and formats nested device params cleanly', async () => {
    fetchMock.mockResolvedValue(Response.json({ id: 99, code: 'ABCD' }))

    const url = await createPlexAuthUrl('/history')
    const clientId = storage.get('plexClientId')

    expect(clientId).toMatch(UUID_V4)
    expect(url).toBe(
      `https://app.plex.tv/auth#?clientID=${clientId}&code=ABCD&forwardUrl=https%3A%2F%2Frewind.example%3FplexPinId%3D99%26callbackUrl%3D%252Fhistory&context%5Bdevice%5D%5Bproduct%5D=Rewindarr`,
    )
  })

  it('omits the callback query parameter for the home route', async () => {
    storage.set('plexClientId', 'existing-id')
    fetchMock.mockResolvedValue(Response.json({ id: 42, code: 'WXYZ' }))

    const url = await createPlexAuthUrl()

    expect(url).toContain(
      'forwardUrl=https%3A%2F%2Frewind.example%3FplexPinId%3D42&',
    )
  })

  it('forwards to the address the login was started from', async () => {
    stubOrigin('http://192.0.2.10:8383')
    fetchMock.mockResolvedValue(Response.json({ id: 42, code: 'WXYZ' }))

    const url = await createPlexAuthUrl()

    expect(url).toContain(
      'forwardUrl=http%3A%2F%2F192.0.2.10%3A8383%3FplexPinId%3D42&',
    )
  })

  it('falls back to crypto.getRandomValues when randomUUID is unavailable on plain HTTP', async () => {
    vi.stubGlobal('crypto', {
      getRandomValues: crypto.getRandomValues.bind(crypto),
    })
    fetchMock.mockResolvedValue(Response.json({ id: 7, code: 'HTTP' }))

    const url = await createPlexAuthUrl()
    const clientId = storage.get('plexClientId')

    expect(clientId).toMatch(UUID_V4)
    expect(url).toContain(`clientID=${clientId}`)
  })

  it('throws when Plex rejects the PIN request', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }))

    await expect(createPlexAuthUrl()).rejects.toThrow('503')
  })
})

describe('getPlexAuthToken', () => {
  it('returns the auth token using the persisted client identifier', async () => {
    storage.set('plexClientId', 'existing-id')
    fetchMock.mockResolvedValue(Response.json({ authToken: 'secret-token' }))

    await expect(getPlexAuthToken('42/evil')).resolves.toBe('secret-token')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://plex.tv/api/v2/pins/42%2Fevil',
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Plex-Client-Identifier': 'existing-id',
        }),
      }),
    )
  })

  it('returns null when the PIN is unconfirmed, fails HTTP, or rejects', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ authToken: null }))
    await expect(getPlexAuthToken('1')).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(getPlexAuthToken('2')).resolves.toBeNull()

    fetchMock.mockRejectedValueOnce(new Error('network'))
    await expect(getPlexAuthToken('3')).resolves.toBeNull()
  })
})
