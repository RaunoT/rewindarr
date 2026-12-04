import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchLivePlexServerId, verifyLivePlexAdminAccess } from './mediaServer'

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('fetchLivePlexServerId', () => {
  it('reads the live machineIdentifier without caching and strips trailing slashes', async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        MediaContainer: { machineIdentifier: 'machine-1' },
      }),
    )

    await expect(fetchLivePlexServerId('http://plex:32400///')).resolves.toBe(
      'machine-1',
    )
    expect(fetchMock).toHaveBeenCalledWith(
      'http://plex:32400/identity',
      expect.objectContaining({
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      }),
    )
  })

  it('returns null when Plex errors, omits machineIdentifier, or cannot be reached', async () => {
    fetchMock.mockResolvedValueOnce(new Response('error', { status: 502 }))
    await expect(fetchLivePlexServerId('http://plex:32400')).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(Response.json({ MediaContainer: {} }))
    await expect(fetchLivePlexServerId('http://plex:32400')).resolves.toBeNull()

    fetchMock.mockRejectedValueOnce(new TypeError('network down'))
    await expect(fetchLivePlexServerId('http://plex:32400')).resolves.toBeNull()
  })
})

describe('verifyLivePlexAdminAccess', () => {
  it('confirms Account ID 1 from /accounts with cache disabled and manual redirects', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        MediaContainer: {
          Account: [
            { id: 0, name: 'system' },
            { id: 1, name: '' },
            { id: 42, name: 'SharedUser' },
          ],
        },
      }),
    )

    await expect(
      verifyLivePlexAdminAccess('http://plex:32400/', 'server-token'),
    ).resolves.toBe('ok')
    expect(fetchMock).toHaveBeenCalledWith(
      'http://plex:32400/accounts',
      expect.objectContaining({
        headers: {
          Accept: 'application/json',
          'X-Plex-Token': 'server-token',
        },
        cache: 'no-store',
        redirect: 'manual',
      }),
    )

    fetchMock.mockResolvedValueOnce(
      Response.json({
        MediaContainer: {
          Account: [{ id: '1', name: 'AnyPlexUsername' }],
        },
      }),
    )
    await expect(
      verifyLivePlexAdminAccess('http://plex:32400', 'server-token'),
    ).resolves.toBe('ok')
  })

  it('returns denied for missing tokens or 401/403 responses', async () => {
    await expect(
      verifyLivePlexAdminAccess('http://plex:32400', ''),
    ).resolves.toBe('denied')
    expect(fetchMock).not.toHaveBeenCalled()

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(
      verifyLivePlexAdminAccess('http://plex:32400', 'bad-token'),
    ).resolves.toBe('denied')

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(
      verifyLivePlexAdminAccess('http://plex:32400', 'non-admin-token'),
    ).resolves.toBe('denied')
  })

  it('returns unavailable on redirects, HTTP failures, malformed payloads, missing Account ID 1, or network errors', async () => {
    for (const response of [
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'http://evil.example/' },
          }),
        ),
      () => Promise.resolve(new Response('error', { status: 500 })),
      () =>
        Promise.resolve(Response.json({ MediaContainer: { Account: 'bad' } })),
      () =>
        Promise.resolve(
          Response.json({
            MediaContainer: { Account: [{ id: 2, name: 'Other' }] },
          }),
        ),
      () => Promise.reject(new TypeError('network down')),
    ]) {
      fetchMock.mockImplementationOnce(response)
      await expect(
        verifyLivePlexAdminAccess('http://plex:32400', 'server-token'),
      ).resolves.toBe('unavailable')
    }
  })
})
