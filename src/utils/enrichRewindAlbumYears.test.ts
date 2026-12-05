import { Play } from '@/types/playHistory'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import { enrichRewindAlbumYears } from './enrichRewindAlbumYears'
import fetchTautulli from './fetchTautulli'

vi.mock('./fetchTautulli', () => ({ default: vi.fn() }))

function track(key: string): Play {
  return { mediaType: 'track', parentRatingKey: key, albumYear: null } as Play
}

describe('enrichRewindAlbumYears', () => {
  it('fetches each album once and preserves the original plays', async () => {
    vi.mocked(fetchTautulli)
      .mockReset()
      .mockResolvedValue({
        response: {
          result: 'success',
          data: { media_type: 'album', year: '1999' },
        },
      } as never)

    const plays = [track('1'), track('1'), track('2')]
    const result = await enrichRewindAlbumYears(plays, DEFAULT_SETTINGS)

    expect(result.map((play) => play.albumYear)).toEqual([1999, 1999, 1999])
    expect(plays.every((play) => play.albumYear === null)).toBe(true)
    expect(fetchTautulli).toHaveBeenCalledTimes(2)
  })

  it('leaves unknown metadata and unsupported sources unknown', async () => {
    vi.mocked(fetchTautulli).mockReset().mockResolvedValue(null)

    const plays = [track('1')]

    expect(await enrichRewindAlbumYears(plays, DEFAULT_SETTINGS)).toEqual(plays)
    vi.mocked(fetchTautulli).mockClear()
    expect(
      await enrichRewindAlbumYears(plays, {
        ...DEFAULT_SETTINGS,
        connection: {
          ...DEFAULT_SETTINGS.connection,
          statisticsSource: 'tracearr',
        },
      }),
    ).toBe(plays)
    expect(fetchTautulli).not.toHaveBeenCalled()
  })

  it('does not sample a larger set of albums', async () => {
    vi.mocked(fetchTautulli).mockClear()

    const plays = Array.from({ length: 101 }, (_, i) => track(String(i)))

    expect(await enrichRewindAlbumYears(plays, DEFAULT_SETTINGS)).toBe(plays)
    expect(fetchTautulli).not.toHaveBeenCalled()
  })
})
