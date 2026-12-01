import { clearNowPlaying, showAppInNowPlaying } from '@/utils/mediaSession'
import { useCallback, useEffect, useRef, useState } from 'react'

type Player = {
  audio: HTMLAudioElement
  url: string | null
  fade: ReturnType<typeof setInterval> | null
  fadeTarget: number | null
  listeners: AbortController
  loadListeners: AbortController | null
  isUnlocked: boolean
  lastUsed: number
}

type Options = {
  // What the current story plays, in order of preference
  sources: string[]
  isPlaying: boolean
  // When the browser won't play before the visitor interacts with the page
  onBlocked: () => void
}

const VOLUME = 0.7
const FADE_DURATION = 800
// Timers keep running in a hidden tab, where animation frames would stop
// before the music fades out
const FADE_STEP = 50
// Two slots are enough to crossfade between tracks without keeping dozens of
// audio pipelines alive on iOS
const SLOT_COUNT = 2
// A 46-byte silent WAV lets Safari unlock the idle slot inside the user tap
// without fetching another track up front
const SILENT_AUDIO =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQIAAAAAAA=='

// Plays the first of the story's sources that loads, fading between tracks
// across a small pool of elements. Each track picks up where it left off.
export default function useStoryMusic({
  sources,
  isPlaying,
  onBlocked,
}: Options) {
  const slotsRef = useRef<Player[]>([])
  const positionsRef = useRef(new Map<string, number>())
  const useOrderRef = useRef(0)
  const onBlockedRef = useRef(onBlocked)
  const [failed, setFailed] = useState<string[]>([])
  const current = sources.find((url) => !failed.includes(url)) ?? null

  useEffect(() => {
    onBlockedRef.current = onBlocked
  }, [onBlocked])

  const savePosition = useCallback((player: Player) => {
    if (
      player.url &&
      Number.isFinite(player.audio.currentTime) &&
      player.audio.currentTime > 0
    ) {
      positionsRef.current.set(player.url, player.audio.currentTime)
    }
  }, [])
  const getSlots = useCallback(() => {
    if (slotsRef.current.length > 0) {
      return slotsRef.current
    }

    for (let i = 0; i < SLOT_COUNT; i++) {
      const audio = new Audio()
      const listeners = new AbortController()
      const player: Player = {
        audio,
        url: null,
        fade: null,
        fadeTarget: null,
        listeners,
        loadListeners: null,
        isUnlocked: false,
        lastUsed: 0,
      }

      audio.loop = true
      audio.volume = 0
      // A missing theme song falls back to the next source
      audio.addEventListener(
        'error',
        () => {
          const failedUrl = player.url

          if (!failedUrl) {
            return
          }

          if (player.fade) {
            clearInterval(player.fade)
            player.fade = null
            player.fadeTarget = null
          }

          player.url = null
          player.loadListeners?.abort()
          player.loadListeners = null
          setFailed((prev) =>
            prev.includes(failedUrl) ? prev : [...prev, failedUrl],
          )
        },
        { signal: listeners.signal },
      )
      slotsRef.current.push(player)
    }

    return slotsRef.current
  }, [])
  const loadTrack = useCallback(
    (player: Player, url: string) => {
      savePosition(player)

      if (player.fade) {
        clearInterval(player.fade)
        player.fade = null
        player.fadeTarget = null
      }

      player.loadListeners?.abort()
      player.loadListeners = null
      player.audio.pause()
      player.audio.volume = 0
      player.url = url
      player.audio.src = url

      const resumeAt = positionsRef.current.get(url) ?? 0

      if (resumeAt > 0) {
        const loadListeners = new AbortController()
        const seek = () => {
          if (player.url !== url) {
            return
          }

          const duration = player.audio.duration

          if (!Number.isFinite(duration) || resumeAt < duration - 0.5) {
            try {
              player.audio.currentTime = resumeAt
            } catch {}
          }
        }

        player.loadListeners = loadListeners

        if (player.audio.readyState >= 1) {
          seek()
        } else {
          player.audio.addEventListener('loadedmetadata', seek, {
            once: true,
            signal: loadListeners.signal,
          })
        }
      }
    },
    [savePosition],
  )
  const play = useCallback(
    (url: string) => {
      const player = pickPlayerSlot(getSlots(), url)

      player.lastUsed = ++useOrderRef.current

      if (player.url !== url) {
        loadTrack(player, url)
      }

      showAppInNowPlaying()

      if (player.audio.paused) {
        player.audio.play().catch((error: unknown) => {
          if (
            error instanceof DOMException &&
            error.name === 'NotAllowedError'
          ) {
            onBlockedRef.current()
          }
        })
      }

      if (
        !(
          !player.audio.paused &&
          player.fade !== null &&
          player.fadeTarget === VOLUME
        )
      ) {
        fadeTo(player, VOLUME)
      }
    },
    [getSlots, loadTrack],
  )
  // Called from the click that turns the sound on. Browsers only let audio
  // start on a click, and Safari remembers it per element, so every pool slot
  // is started here without fetching every track up front.
  const unlock = useCallback(() => {
    const slots = getSlots()
    const active = current ? pickPlayerSlot(slots, current) : null

    for (const slot of slots) {
      if (slot === active && current) {
        slot.isUnlocked = true
        play(current)
      } else if (!slot.isUnlocked) {
        slot.isUnlocked = true

        if (!slot.url) {
          slot.audio.src = SILENT_AUDIO
        }

        slot.audio.play().catch(() => {})
        slot.audio.pause()
      }
    }
  }, [current, getSlots, play])

  useEffect(() => {
    for (const player of slotsRef.current) {
      if ((player.url !== current || !isPlaying) && shouldFadeOut(player)) {
        fadeTo(player, 0, () => {
          savePosition(player)
          player.audio.pause()
        })
      }
    }

    if (current && isPlaying) {
      play(current)
    }
  }, [current, isPlaying, play, savePosition])

  useEffect(() => {
    const slots = slotsRef.current
    const positions = positionsRef.current

    return () => {
      for (const { audio, fade, listeners, loadListeners } of slots) {
        if (fade) {
          clearInterval(fade)
        }

        loadListeners?.abort()
        // Emptying the source isn't the track failing
        listeners.abort()
        audio.pause()
        // Stops the download too
        audio.removeAttribute('src')
        audio.load()
      }

      slots.length = 0
      positions.clear()
      clearNowPlaying()
    }
  }, [])

  return { unlock }
}

export function pickPlayerSlot<
  T extends Pick<Player, 'url' | 'audio' | 'fade' | 'lastUsed'>,
>(slots: T[], url: string): T {
  const existing = slots.find((slot) => slot.url === url)

  if (existing) {
    return existing
  }

  const unused = slots.find((slot) => slot.url === null)

  if (unused) {
    return unused
  }

  const idle = slots.filter((slot) => slot.audio.paused && !slot.fade)
  const candidates = idle.length ? idle : slots

  return candidates.reduce((best, slot) => {
    if (slot.lastUsed !== best.lastUsed) {
      return slot.lastUsed < best.lastUsed ? slot : best
    }

    return slot.audio.volume < best.audio.volume ? slot : best
  })
}

export function shouldFadeOut(player: Pick<Player, 'audio' | 'fade'>): boolean {
  return (
    !player.audio.paused ||
    !!player.fade ||
    (player.audio.volume > 0 && canControlVolume(player.audio))
  )
}

// iOS ignores writes to `audio.volume`, leaving it at 1
function canControlVolume(audio: HTMLAudioElement): boolean {
  const before = audio.volume
  const probe = before > 0.5 ? before - 0.01 : before + 0.01

  audio.volume = probe

  const changed = Math.abs(audio.volume - before) > 0.001

  audio.volume = before

  return changed
}

export function fadeTo(
  player: Pick<Player, 'audio' | 'fade'> & { fadeTarget?: number | null },
  target: number,
  onDone?: () => void,
) {
  if (player.fade) {
    clearInterval(player.fade)
    player.fade = null
    player.fadeTarget = null
  }

  const from = player.audio.volume

  if (Math.abs(from - target) < 0.001 || !canControlVolume(player.audio)) {
    player.audio.volume = target
    player.fadeTarget = null
    onDone?.()

    return
  }

  const start = performance.now()
  const fade = setInterval(() => {
    const progress = Math.min((performance.now() - start) / FADE_DURATION, 1)

    player.audio.volume = from + (target - from) * progress

    if (progress === 1) {
      clearInterval(fade)
      player.fade = null
      player.fadeTarget = null
      onDone?.()
    }
  }, FADE_STEP)

  player.fade = fade
  player.fadeTarget = target
}
