import { clearNowPlaying, showAppInNowPlaying } from '@/utils/mediaSession'
import { useCallback, useEffect, useRef, useState } from 'react'

type Player = {
  audio: HTMLAudioElement
  url: string | null
  fade: ReturnType<typeof setInterval> | null
  fadeTarget: number | null
  listeners: AbortController
  loadListeners: AbortController | null
  handoffListeners: AbortController | null
  handoffTimer: ReturnType<typeof setTimeout> | null
  isUnlocked: boolean
  lastUsed: number
  playAttempt: number
}

type Options = {
  // What the current story plays, in order of preference
  sources: string[]
  // Played until a story brings its own, like on the first ones
  fallbackSources?: string[]
  volume?: number
  isPlaying: boolean
  // When the browser won't play before the visitor interacts with the page
  onBlocked: () => void
}

export type StoryMusicControllerOptions = {
  createAudio?: () => HTMLAudioElement
  onBlocked: () => void
  onFailed: (url: string) => void
  onPlay?: () => void
  onDispose?: () => void
}

export type StoryMusicController = {
  sync: (current: string | null, isPlaying: boolean) => void
  unlock: (current: string | null) => void
  dispose: () => void
  setVolume: (volume: number) => void
  getSlots: () => Player[]
}

const VOLUME = 0.7
const FADE_DURATION = 800
// Timers keep running in a hidden tab, where animation frames would stop
// before the music fades out
const FADE_STEP = 50
// Two slots are enough to crossfade between tracks without keeping dozens of
// audio pipelines alive on iOS
const SLOT_COUNT = 2

// How long the outgoing track keeps playing while waiting for a cold switch to
// buffer before handing over
export const HANDOFF_TIMEOUT_MS = 1500

const MAX_SEEK_ATTEMPTS = 8
// A 46-byte silent WAV lets Safari unlock the idle slot inside the user tap
// without fetching another track up front
const SILENT_AUDIO =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQIAAAAAAA=='

function canSeekTo(audio: HTMLAudioElement, target: number): boolean {
  const { seekable } = audio

  if (!seekable) {
    return audio.readyState >= 1
  }

  for (let i = 0; i < seekable.length; i++) {
    if (seekable.start(i) <= target && target <= seekable.end(i)) {
      return true
    }
  }

  return false
}

export function createStoryMusicController({
  createAudio = () => new Audio(),
  onBlocked,
  onFailed,
  onPlay = showAppInNowPlaying,
  onDispose = clearNowPlaying,
}: StoryMusicControllerOptions): StoryMusicController {
  const slots: Player[] = []
  const positions = new Map<string, number>()

  let useOrder = 0
  let desiredUrl: string | null = null
  let desiredPlaying = false
  let volume = VOLUME

  function setVolume(next: number) {
    volume = Math.min(Math.max(next, 0), 1)

    for (const slot of slots) {
      if (desiredPlaying && slot.url === desiredUrl && !slot.handoffListeners) {
        if (slot.fade) {
          clearInterval(slot.fade)
          slot.fade = null
          slot.fadeTarget = null
        }

        slot.audio.volume = volume
      }
    }
  }

  function savePosition(player: Player) {
    if (
      player.url &&
      Number.isFinite(player.audio.currentTime) &&
      player.audio.currentTime > 0
    ) {
      positions.set(player.url, player.audio.currentTime)
    }
  }

  function cancelHandoff(player: Player) {
    player.handoffListeners?.abort()
    player.handoffListeners = null

    if (player.handoffTimer) {
      clearTimeout(player.handoffTimer)
      player.handoffTimer = null
    }
  }

  function ensureSlots(): Player[] {
    if (slots.length > 0) {
      return slots
    }

    for (let i = 0; i < SLOT_COUNT; i++) {
      const audio = createAudio()
      const listeners = new AbortController()
      const player: Player = {
        audio,
        url: null,
        fade: null,
        fadeTarget: null,
        listeners,
        loadListeners: null,
        handoffListeners: null,
        handoffTimer: null,
        isUnlocked: false,
        lastUsed: 0,
        playAttempt: 0,
      }

      audio.loop = true
      audio.preload = 'auto'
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

          cancelHandoff(player)
          player.playAttempt++
          player.url = null
          player.loadListeners?.abort()
          player.loadListeners = null
          onFailed(failedUrl)
        },
        { signal: listeners.signal },
      )
      slots.push(player)
    }

    return slots
  }

  function loadTrack(player: Player, url: string) {
    savePosition(player)
    cancelHandoff(player)
    player.playAttempt++

    if (player.fade) {
      clearInterval(player.fade)
      player.fade = null
      player.fadeTarget = null
    }

    player.loadListeners?.abort()
    player.loadListeners = null

    if (!player.audio.paused) {
      player.audio.pause()
    }

    player.audio.volume = 0
    player.url = url
    player.audio.src = url

    const resumeAt = positions.get(url) ?? 0

    if (resumeAt > 0) {
      const loadListeners = new AbortController()

      let attempts = 0

      const clearSeekListeners = () => {
        loadListeners.abort()

        if (player.loadListeners === loadListeners) {
          player.loadListeners = null
        }
      }
      const trySeek = () => {
        if (player.url !== url) {
          clearSeekListeners()

          return
        }

        const duration = player.audio.duration

        if (Number.isFinite(duration) && resumeAt >= duration - 0.5) {
          clearSeekListeners()

          return
        }

        if (!player.audio.paused && player.audio.currentTime > 2) {
          clearSeekListeners()

          return
        }

        if (!canSeekTo(player.audio, resumeAt)) {
          attempts++

          if (attempts >= MAX_SEEK_ATTEMPTS) {
            clearSeekListeners()
          }

          return
        }

        try {
          player.audio.currentTime = resumeAt
        } catch {}

        if (Math.abs(player.audio.currentTime - resumeAt) <= 1) {
          clearSeekListeners()

          return
        }

        attempts++

        if (attempts >= MAX_SEEK_ATTEMPTS) {
          clearSeekListeners()
        }
      }

      player.loadListeners = loadListeners

      for (const event of [
        'loadedmetadata',
        'durationchange',
        'canplay',
        'progress',
      ]) {
        player.audio.addEventListener(event, trySeek, {
          signal: loadListeners.signal,
        })
      }

      if (player.audio.readyState >= 1) {
        trySeek()
      }
    }
  }

  function stopOtherSlots(keep: Player | null) {
    for (const slot of slots) {
      if (slot === keep) {
        continue
      }

      cancelHandoff(slot)

      if (shouldFadeOut(slot)) {
        slot.playAttempt++
        fadeTo(slot, 0, () => {
          savePosition(slot)
          slot.audio.pause()
        })
      }
    }
  }

  function startSlotPlay(
    player: Player,
    url: string,
    { forcePlay = false }: { forcePlay?: boolean } = {},
  ) {
    cancelHandoff(player)
    player.lastUsed = ++useOrder

    if (player.url !== url) {
      loadTrack(player, url)
    }

    onPlay()

    if (forcePlay || player.audio.paused) {
      const attempt = ++player.playAttempt

      Promise.resolve(player.audio.play()).catch((error: unknown) => {
        if (
          desiredPlaying &&
          desiredUrl === url &&
          player.url === url &&
          player.playAttempt === attempt &&
          error instanceof DOMException &&
          error.name === 'NotAllowedError'
        ) {
          onBlocked()
        }
      })
    }

    if (!(
      !player.audio.paused &&
      player.fade !== null &&
      player.fadeTarget === volume
    )) {
      fadeTo(player, volume)
    }
  }

  function sync(current: string | null, isPlaying: boolean) {
    desiredUrl = current
    desiredPlaying = isPlaying

    if (!isPlaying || !current) {
      stopOtherSlots(null)

      return
    }

    const allSlots = ensureSlots()
    const existing = allSlots.find((slot) => slot.url === current)
    const hasOutgoing = allSlots.some(
      (slot) => slot.url !== current && !slot.audio.paused,
    )

    if (
      !hasOutgoing ||
      (existing && (!existing.audio.paused || existing.audio.readyState >= 2))
    ) {
      const player = pickPlayerSlot(allSlots, current)

      stopOtherSlots(player)
      startSlotPlay(player, current)

      return
    }

    const player = pickPlayerSlot(allSlots, current)

    for (const slot of allSlots) {
      if (slot !== player) {
        cancelHandoff(slot)
      }
    }

    if (player.url !== current) {
      cancelHandoff(player)
      loadTrack(player, current)
    }

    if (!player.handoffListeners) {
      const handoffListeners = new AbortController()
      const commit = () => {
        if (handoffListeners.signal.aborted) {
          return
        }

        cancelHandoff(player)

        if (
          desiredPlaying &&
          desiredUrl === current &&
          player.url === current
        ) {
          stopOtherSlots(player)
          startSlotPlay(player, current)
        }
      }

      player.handoffListeners = handoffListeners
      player.audio.addEventListener('canplay', commit, {
        once: true,
        signal: handoffListeners.signal,
      })
      player.handoffTimer = setTimeout(commit, HANDOFF_TIMEOUT_MS)

      if (player.audio.readyState >= 2) {
        commit()
      }
    }
  }

  function unlock(current: string | null) {
    const allSlots = ensureSlots()
    const active = current ? pickPlayerSlot(allSlots, current) : null
    const hasOtherPlaying = allSlots.some(
      (slot) => slot !== active && !slot.audio.paused,
    )

    for (const slot of allSlots) {
      if (slot === active && current) {
        slot.isUnlocked = true

        if (hasOtherPlaying && slot.handoffListeners) {
          Promise.resolve(slot.audio.play()).catch(() => {})
          slot.audio.pause()
        } else {
          desiredUrl = current
          desiredPlaying = true
          startSlotPlay(slot, current, { forcePlay: true })
        }
      } else if (!slot.isUnlocked) {
        slot.isUnlocked = true

        if (!slot.url) {
          slot.audio.src = SILENT_AUDIO
        }

        Promise.resolve(slot.audio.play()).catch(() => {})
        slot.audio.pause()
      }
    }
  }

  function dispose() {
    desiredUrl = null
    desiredPlaying = false

    for (const player of slots) {
      const { audio, fade, listeners, loadListeners } = player

      cancelHandoff(player)
      player.playAttempt++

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
    onDispose()
  }

  return {
    sync,
    unlock,
    dispose,
    setVolume,
    getSlots: () => slots,
  }
}

// Plays the first of the story's sources that loads, fading between tracks
// across a small pool of elements. Each track picks up where it left off. A
// story without any keeps the last track playing.
export default function useStoryMusic({
  sources,
  fallbackSources = [],
  volume = VOLUME,
  isPlaying,
  onBlocked,
}: Options) {
  const controllerRef = useRef<StoryMusicController | null>(null)
  const onBlockedRef = useRef(onBlocked)
  const [failed, setFailed] = useState<string[]>([])
  const current = sources.find((url) => !failed.includes(url)) ?? null
  // The tracks already picked, latest first
  const [recent, setRecent] = useState<string[]>([])

  if (current && recent[0] !== current) {
    setRecent([current, ...recent.filter((url) => url !== current)])
  }

  const track =
    current ??
    [...recent, ...fallbackSources].find((url) => !failed.includes(url)) ??
    null

  useEffect(() => {
    onBlockedRef.current = onBlocked
  }, [onBlocked])

  const getController = useCallback(() => {
    controllerRef.current ??= createStoryMusicController({
      onBlocked: () => onBlockedRef.current(),
      onFailed: (failedUrl) =>
        setFailed((prev) =>
          prev.includes(failedUrl) ? prev : [...prev, failedUrl],
        ),
    })

    return controllerRef.current
  }, [])
  // Called from the click that turns the sound on. Browsers only let audio
  // start on a click, and Safari remembers it per element, so every pool slot
  // is started here without fetching every track up front.
  const unlock = useCallback(() => {
    getController().unlock(track)
  }, [track, getController])

  useEffect(() => {
    getController().setVolume(volume)
  }, [volume, getController])

  useEffect(() => {
    getController().sync(track, isPlaying)
  }, [track, isPlaying, getController])

  useEffect(() => {
    return () => {
      controllerRef.current?.dispose()
      controllerRef.current = null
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
