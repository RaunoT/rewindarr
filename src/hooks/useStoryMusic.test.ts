import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fadeTo, pickPlayerSlot, shouldFadeOut } from './useStoryMusic'

function makePlayer({
  url = null,
  volume = 0,
  paused = true,
  readOnlyVolume = false,
  fade = null,
  lastUsed = 0,
}: {
  url?: string | null
  volume?: number
  paused?: boolean
  readOnlyVolume?: boolean
  fade?: ReturnType<typeof setInterval> | null
  lastUsed?: number
} = {}) {
  const audio = {
    paused,
    pause: vi.fn(),
  } as unknown as HTMLAudioElement

  if (readOnlyVolume) {
    Object.defineProperty(audio, 'volume', {
      get: () => volume,
      set: () => {},
    })
  } else {
    audio.volume = volume
  }

  return {
    audio,
    url,
    fade,
    listeners: new AbortController(),
    lastUsed,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('shouldFadeOut', () => {
  it('skips already silent paused players without an active fade', () => {
    expect(shouldFadeOut(makePlayer({ volume: 0, paused: true }))).toBe(false)
    expect(shouldFadeOut(makePlayer({ volume: 0.7, paused: true }))).toBe(true)
    expect(shouldFadeOut(makePlayer({ volume: 0, paused: false }))).toBe(true)
  })

  it('skips paused players on iOS where volume stays read-only at 1', () => {
    expect(
      shouldFadeOut(
        makePlayer({ volume: 1, paused: true, readOnlyVolume: true }),
      ),
    ).toBe(false)
    expect(
      shouldFadeOut(
        makePlayer({ volume: 1, paused: false, readOnlyVolume: true }),
      ),
    ).toBe(true)
  })
})

describe('pickPlayerSlot', () => {
  it('reuses a slot already loaded with the same track', () => {
    const first = makePlayer({ url: 'track-a', lastUsed: 10 })
    const second = makePlayer({ url: null, lastUsed: 0 })

    expect(pickPlayerSlot([first, second], 'track-a')).toBe(first)
  })

  it('prefers an unused slot before evicting a loaded track', () => {
    const first = makePlayer({ url: 'track-a', lastUsed: 1 })
    const second = makePlayer({ url: null, lastUsed: 2 })

    expect(pickPlayerSlot([first, second], 'track-b')).toBe(second)
  })

  it('prefers the least recently used paused slot so the recent track stays warm', () => {
    const background = makePlayer({
      url: 'bg-track',
      paused: true,
      lastUsed: 5,
    })
    const olderTheme = makePlayer({
      url: 'old-theme',
      paused: true,
      lastUsed: 2,
    })

    expect(pickPlayerSlot([background, olderTheme], 'new-theme')).toBe(
      olderTheme,
    )
  })

  it('avoids active or fading slots when another idle slot exists', () => {
    const active = makePlayer({
      url: 'current',
      paused: false,
      lastUsed: 1,
    })
    const idle = makePlayer({
      url: 'previous',
      paused: true,
      lastUsed: 5,
    })

    expect(pickPlayerSlot([active, idle], 'next')).toBe(idle)
  })

  it('falls back to the least recently used slot during rapid crossfades', () => {
    const fadeA = setInterval(() => {}, 1000)
    const fadeB = setInterval(() => {}, 1000)
    const older = makePlayer({
      url: 'a',
      paused: false,
      fade: fadeA,
      lastUsed: 3,
      volume: 0.7,
    })
    const newer = makePlayer({
      url: 'b',
      paused: false,
      fade: fadeB,
      lastUsed: 4,
      volume: 0.2,
    })

    expect(pickPlayerSlot([older, newer], 'c')).toBe(older)

    clearInterval(fadeA)
    clearInterval(fadeB)
  })

  it('breaks equal lastUsed ties by lowest volume', () => {
    const louder = makePlayer({
      url: 'a',
      paused: false,
      lastUsed: 3,
      volume: 0.7,
    })
    const quieter = makePlayer({
      url: 'b',
      paused: false,
      lastUsed: 3,
      volume: 0.1,
    })

    expect(pickPlayerSlot([louder, quieter], 'c')).toBe(quieter)
  })
})

describe('fadeTo', () => {
  it('skips spawning a timer when already at the target volume', () => {
    const player = makePlayer({ volume: 0, paused: false })
    const onDone = vi.fn()

    fadeTo(player, 0, onDone)

    expect(player.fade).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('pauses immediately without a timer when volume is read-only (iOS Safari)', () => {
    const player = makePlayer({
      volume: 1,
      paused: false,
      readOnlyVolume: true,
    })
    const onDone = vi.fn(() => player.audio.pause())

    fadeTo(player, 0, onDone)

    expect(player.fade).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(player.audio.pause).toHaveBeenCalledTimes(1)
  })

  it('fades smoothly over 800ms when volume is controllable', () => {
    const player = makePlayer({ volume: 0, paused: false })
    const onDone = vi.fn()

    fadeTo(player, 0.7, onDone)

    expect(player.fade).not.toBeNull()
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(400)
    expect(player.audio.volume).toBeGreaterThan(0)
    expect(player.audio.volume).toBeLessThan(0.7)
    expect(onDone).not.toHaveBeenCalled()

    vi.advanceTimersByTime(400)
    expect(player.audio.volume).toBe(0.7)
    expect(player.fade).toBeNull()
    expect(onDone).toHaveBeenCalledTimes(1)
  })
})
