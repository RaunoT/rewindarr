'use client'

import {
  readStorage,
  writeStorage,
} from '@/app/_components/GlobalContextProvider'
import Loader from '@/components/Loader'
import useFullscreen from '@/hooks/useFullscreen'
import useStoryMusic from '@/hooks/useStoryMusic'
import { trackEvent } from '@/utils/analytics'
import { AutoplaySpeed } from '@/utils/constants'
import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PauseIcon,
  PlayIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
} from '@heroicons/react/24/outline'
import clsx from 'clsx'
import { motion, MotionConfig } from 'motion/react'
import { useTranslations } from 'next-intl'
import {
  createContext,
  FocusEvent,
  Fragment,
  PointerEvent,
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import StoriesIntro from './StoriesIntro'
import StoryBackdrop from './StoryBackdrop'
import { getStepMusic, StepMusic } from './storyMusic'
import useAutoplay from './useAutoplay'
import useSlideFade from './useSlideFade'

type StoryStep = {
  // The latest statement shown, by its step in the story
  step: number
  registerStep: (step: number) => () => void
}

// The story's current step, which each statement reads to know whether to
// show, so the controls can step from statement to statement
export const StoryStepContext = createContext<StoryStep>({
  step: 0,
  registerStep: () => () => {},
})

// Lets the last story offer to start over
export const StoryRestartContext = createContext<() => void>(() => {})

export type Story = {
  // Names the story in analytics
  id: string
  // What plays during the story, in order of preference
  music?: string[]
  // What plays instead from a statement on, such as a title's theme song
  // once the title shows
  stepMusic?: StepMusic[]
  // The art behind the story, tried in turn
  art?: string[]
} & (
  | { type: 'component'; component: () => ReactNode }
  // Still on the way, so it shows as loading
  | { type: 'loading' }
)

type StoryView = {
  story: string
  story_number: number
}

type Props = {
  stories: Story[]
  // The admin's, until the viewer turns autoplay on or off themselves
  isAutoplayDefault?: boolean
  autoplaySpeed?: AutoplaySpeed
  classNames?: {
    main?: string
    storyContainer?: string
  }
}

const INTRO_SEEN_KEY = 'rewindIntroSeen'
const SOUND_KEY = 'rewindSound'
const AUTOPLAY_KEY = 'rewindAutoplay'
const VOLUME_KEY = 'rewindVolume'
const NO_MUSIC: string[] = []
const NO_STEP_MUSIC: StepMusic[] = []
const NO_ART: string[] = []
// A longer press or a drag doesn't count as a tap
const TAP_MAX_DURATION = 500
const TAP_MAX_DISTANCE = 10
// Without a cursor or arrow keys, the tap areas aren't obvious
const TOUCH_QUERY = '(hover: none) and (pointer: coarse)'
// Anything that already owns Space/arrow keys or taps must not drive the stories
const INTERACTIVE_SELECTOR = [
  'button',
  'a',
  'input',
  'select',
  'textarea',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="listbox"]',
  '[role="option"]',
  '[role="combobox"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="slider"]',
  '[role="dialog"]',
  '[data-trigger]',
].join(',')

function isInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element && !!target.closest(INTERACTIVE_SELECTOR)
}

function subscribeToVisibility(onChange: () => void) {
  document.addEventListener('visibilitychange', onChange)

  return () => document.removeEventListener('visibilitychange', onChange)
}

function getIsHidden() {
  return document.hidden
}

// Counts as hidden until hydrated, so nothing plays before then
function getServerIsHidden() {
  return true
}

export default function Stories({
  stories,
  isAutoplayDefault = false,
  autoplaySpeed = 'normal',
}: Props) {
  const t = useTranslations('Rewind.Stories')
  const [currentIndex, setCurrentIndex] = useState(0)
  // Unknown until mounted, so the first story waits for it
  const [isIntroShown, setIsIntroShown] = useState<boolean | null>(null)
  const [isSoundOn, setIsSoundOn] = useState(false)
  const [volume, setVolume] = useState(0.7)
  // False on iOS, which only follows the hardware buttons
  const [canSetVolume, setCanSetVolume] = useState(false)
  // The browser wouldn't start the music before the visitor interacted
  const [isSoundBlocked, setIsSoundBlocked] = useState(false)
  // Whether the pooled audio elements have been unlocked from a click or key
  const [isMusicUnlocked, setIsMusicUnlocked] = useState(false)
  const [isAutoplayOn, setIsAutoplayOn] = useState(false)
  // A press on the story holds it there until it's let go
  const [isPressed, setIsPressed] = useState(false)
  // The statement the viewer was at when they used something in the story,
  // such as a link or the summary's buttons. Autoplay waits there for them.
  const [heldStatement, setHeldStatement] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [step, setStep] = useState(0)
  // Going back starts the previous story on its first statement until its
  // statements have registered, so its music waits for the last one
  const [isSeekingToEnd, setIsSeekingToEnd] = useState(false)
  // The steps of the current story's statements
  const [steps, setSteps] = useState<number[]>([])
  const isHidden = useSyncExternalStore(
    subscribeToVisibility,
    getIsHidden,
    getServerIsHidden,
  )
  const sectionRef = useRef<HTMLElement>(null)
  const slideRef = useRef<HTMLDivElement>(null)
  const introButtonRef = useRef<HTMLButtonElement>(null)
  const soundButtonRef = useRef<HTMLButtonElement>(null)
  const shouldRestoreFocusRef = useRef(false)
  const shouldSeekToEndRef = useRef(false)
  const stepsRef = useRef<number[]>([])
  const trackedIndexRef = useRef<number | null>(null)
  // Views wait here until every story is in, as each carries the count
  const untrackedViewsRef = useRef<StoryView[]>([])
  const hasTrackedCompleteRef = useRef(false)
  const tapStartRef = useRef<{
    pointerId: number
    x: number
    y: number
    time: number
  } | null>(null)
  const currentStory = stories[currentIndex]
  const currentStoryId = currentStory?.id
  const isCurrentStoryIn = currentStory?.type === 'component'
  // The stories still on the way can leave some out, so until they're in,
  // neither the count nor the progress bar is known
  const isComplete = stories.every((story) => story.type === 'component')
  // The card, so the art and the snow fill the screen too
  const getPlayer = useCallback(
    () => sectionRef.current?.closest('.rewind-player'),
    [],
  )
  const fullscreen = useFullscreen(getPlayer)
  const hasMusic = stories.some(
    (story) =>
      !!story.music?.length ||
      !!story.stepMusic?.some(({ music }) => music.length > 0),
  )
  const waitForInteraction = useCallback(() => setIsSoundBlocked(true), [])
  const { unlock } = useStoryMusic({
    sources: getStepMusic(
      currentStory?.music ?? NO_MUSIC,
      currentStory?.stepMusic ?? NO_STEP_MUSIC,
      step,
    ),
    // Every story's music in order, so the first ones aren't silent
    fallbackSources: stories.flatMap((story) => [
      ...(story.music ?? NO_MUSIC),
      ...(story.stepMusic ?? NO_STEP_MUSIC).flatMap(({ music }) => music),
    ]),
    volume,
    isPlaying:
      isSoundOn && !isHidden && isIntroShown === false && !isSeekingToEnd,
    onBlocked: waitForInteraction,
  })
  const unlockMusic = useCallback(() => {
    unlock()
    setIsMusicUnlocked(true)
  }, [unlock])
  const getPositionLabel = useCallback(
    (index: number) =>
      isComplete
        ? t('storyPosition', { current: index + 1, total: stories.length })
        : t('storyNumber', { current: index + 1 }),
    [isComplete, stories.length, t],
  )
  // A statement that is left out leaves a gap in the steps, which is skipped
  const storySteps = useMemo(
    () => [...new Set(steps)].sort((a, b) => a - b),
    [steps],
  )
  const nextStep = storySteps.find((other) => other > step)
  const shownSteps = storySteps.filter((other) => other <= step)
  // Fills as the story's statements are stepped through
  const progress = storySteps.length ? shownSteps.length / storySteps.length : 0
  const statement = `${currentIndex}:${step}`

  // The hold ends once the viewer moves on, so coming back to the statement
  // plays on
  if (heldStatement !== null && heldStatement !== statement) {
    setHeldStatement(null)
  }

  const canGoBack = currentIndex > 0 || shownSteps.length > 1
  // A story still on the way holds the viewer there, or it would arrive
  // behind them
  const canGoForward =
    isCurrentStoryIn &&
    (currentIndex < stories.length - 1 || nextStep !== undefined)
  const isAtEnd = isComplete && !canGoForward
  const isAutoplayActive = isAutoplayOn && !isAtEnd
  const goTo = useCallback(
    (index: number, isAtEnd = false) => {
      if (index < 0 || index >= stories.length || index === currentIndex) {
        return
      }

      // The slide is about to unmount, so keep focus from dropping to <body>
      if (slideRef.current?.contains(document.activeElement)) {
        shouldRestoreFocusRef.current = true
      }

      // Going back lands on the previous story's last statement
      shouldSeekToEndRef.current = isAtEnd
      setIsSeekingToEnd(isAtEnd)
      setStep(0)
      setCurrentIndex(index)
      setAnnouncement(getPositionLabel(index))
    },
    [currentIndex, stories.length, getPositionLabel],
  )
  const goToNext = useCallback(() => {
    if (!isCurrentStoryIn) {
      return
    }

    if (nextStep !== undefined) {
      setStep(nextStep)
    } else {
      goTo(currentIndex + 1)
    }
  }, [goTo, currentIndex, nextStep, isCurrentStoryIn])
  // Hides the latest statement, or goes back a story from the first one
  const goToPrev = useCallback(() => {
    if (shownSteps.length > 1) {
      setStep(shownSteps[shownSteps.length - 2])
    } else {
      goTo(currentIndex - 1, true)
    }
  }, [goTo, currentIndex, shownSteps])
  const registerStep = useCallback((statementStep: number) => {
    stepsRef.current = [...stepsRef.current, statementStep]
    setSteps(stepsRef.current)

    return () => {
      const index = stepsRef.current.indexOf(statementStep)

      if (index === -1) {
        return
      }

      stepsRef.current = [
        ...stepsRef.current.slice(0, index),
        ...stepsRef.current.slice(index + 1),
      ]
      setSteps(stepsRef.current)
    }
  }, [])
  const restart = useCallback(() => goTo(0), [goTo])
  // Moves on by itself, each statement staying up for as long as it takes to
  // read. Its time also fills the progress bar.
  const autoplayProgress = useAutoplay({
    slideRef,
    storyIndex: currentIndex,
    step,
    isStoryEnd: nextStep === undefined,
    isRunning:
      isAutoplayActive &&
      isCurrentStoryIn &&
      isIntroShown === false &&
      !isHidden &&
      !isPressed &&
      heldStatement !== statement,
    speed: autoplaySpeed,
    from: storySteps.length
      ? Math.max(shownSteps.length - 1, 0) / storySteps.length
      : 0,
    to: progress,
    onEnd: goToNext,
  })
  const toggleAutoplay = useCallback(() => {
    if (isAtEnd) {
      if (!canGoBack) {
        return
      }

      setIsAutoplayOn(true)
      setHeldStatement(null)
      writeStorage(AUTOPLAY_KEY, 'on')

      if (currentIndex === 0) {
        setStep(0)
      } else {
        goTo(0)
      }

      return
    }

    const isOn = !isAutoplayOn

    setIsAutoplayOn(isOn)
    setHeldStatement(null)
    writeStorage(AUTOPLAY_KEY, isOn ? 'on' : 'off')
  }, [canGoBack, currentIndex, goTo, isAtEnd, isAutoplayOn])
  const dismissIntro = useCallback(() => {
    // Still dismissed when storage is blocked, it just shows again next time
    writeStorage(INTRO_SEEN_KEY, 'true')
    // The slide can only take focus once it's no longer inert
    shouldRestoreFocusRef.current = true
    setIsIntroShown(false)

    // The music waits for the intro, and this click lets it start
    if (isSoundOn && hasMusic) {
      unlockMusic()
    }
  }, [hasMusic, isSoundOn, unlockMusic])
  // Music that waits for a click shows as off, so the button starts it
  const isSoundAudible = isSoundOn && !isSoundBlocked
  const toggleSound = useCallback(() => {
    const isOn = !isSoundAudible

    if (isOn) {
      unlockMusic()
    }

    setIsSoundOn(isOn)
    setIsSoundBlocked(false)
    writeStorage(SOUND_KEY, isOn ? 'on' : 'off')
  }, [isSoundAudible, unlockMusic])
  const handlePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) {
        tapStartRef.current = null

        return
      }

      setIsPressed(true)

      if (isInteractiveTarget(e.target)) {
        tapStartRef.current = null
        setHeldStatement(statement)

        return
      }

      tapStartRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        time: e.timeStamp,
      }
    },
    [statement],
  )
  // Reached with the keyboard, which a press doesn't tell
  const handleFocus = useCallback(
    (e: FocusEvent<HTMLDivElement>) => {
      if (isInteractiveTarget(e.target)) {
        setHeldStatement(statement)
      }
    },
    [statement],
  )
  // Only a tap that started on the slide steps the story
  const handlePointerUp = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const tapStart = tapStartRef.current

      tapStartRef.current = null

      if (
        !tapStart ||
        tapStart.pointerId !== e.pointerId ||
        e.timeStamp - tapStart.time > TAP_MAX_DURATION ||
        Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) >
          TAP_MAX_DISTANCE ||
        isInteractiveTarget(e.target)
      ) {
        return
      }

      const rect = e.currentTarget.getBoundingClientRect()
      const clickX = e.clientX - rect.left
      const isLeftSide = clickX < rect.width / 3

      if (isLeftSide) {
        goToPrev()
      } else {
        goToNext()
      }
    },
    [goToNext, goToPrev],
  )

  useEffect(() => {
    // The new story's statements have registered by now (including 0-step ones)
    if (shouldSeekToEndRef.current && isCurrentStoryIn) {
      shouldSeekToEndRef.current = false
      setStep(Math.max(0, ...stepsRef.current))
      setIsSeekingToEnd(false)
    }
  }, [currentIndex, isCurrentStoryIn, steps])

  useEffect(() => {
    // oxlint-disable-next-line react-hooks/set-state-in-effect
    setIsIntroShown(
      window.matchMedia(TOUCH_QUERY).matches && !readStorage(INTRO_SEEN_KEY),
    )
    // On unless the visitor turned it off
    setIsSoundOn(readStorage(SOUND_KEY) !== 'off')

    const savedVolume = Number(readStorage(VOLUME_KEY) ?? NaN)

    if (savedVolume >= 0 && savedVolume <= 1) {
      setVolume(savedVolume)
    }

    const probe = new Audio()

    probe.volume = 0.5
    setCanSetVolume(probe.volume === 0.5)

    // As the admin set it, unless the visitor turned it on or off
    const autoplay = readStorage(AUTOPLAY_KEY)

    setIsAutoplayOn(
      autoplay === 'on' || autoplay === 'off'
        ? autoplay === 'on'
        : isAutoplayDefault,
    )
  }, [isAutoplayDefault])

  // The press can be let go anywhere, or end in a scroll
  useEffect(() => {
    if (!isPressed) {
      return
    }

    const listeners = new AbortController()
    const release = () => setIsPressed(false)

    window.addEventListener('pointerup', release, { signal: listeners.signal })
    window.addEventListener('pointercancel', release, {
      signal: listeners.signal,
    })

    return () => listeners.abort()
  }, [isPressed])

  // Browsers only start audio on a click or a key press, so blocked music
  // starts on the visitor's first one, wherever it is
  useEffect(() => {
    if (
      (!isSoundBlocked && isMusicUnlocked) ||
      !hasMusic ||
      !isSoundOn ||
      isIntroShown !== false
    ) {
      return
    }

    const listeners = new AbortController()
    const start = (e: Event) => {
      // The sound button has its own say
      if (soundButtonRef.current?.contains(e.target as Node)) {
        return
      }

      listeners.abort()
      setIsSoundBlocked(false)
      unlockMusic()
    }

    document.addEventListener('click', start, {
      capture: true,
      signal: listeners.signal,
    })
    document.addEventListener('keydown', start, {
      capture: true,
      signal: listeners.signal,
    })

    return () => listeners.abort()
  }, [
    isSoundBlocked,
    isMusicUnlocked,
    hasMusic,
    isSoundOn,
    isIntroShown,
    unlockMusic,
  ])

  useEffect(() => {
    if (isIntroShown) {
      introButtonRef.current?.focus({ preventScroll: true })
    }
  }, [isIntroShown])

  useEffect(() => {
    if (isIntroShown !== false) {
      return
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.shiftKey ||
        isInteractiveTarget(e.target)
      ) {
        return
      }

      if (e.key === 'ArrowLeft') {
        goToPrev()
      } else if (e.key === 'ArrowRight') {
        goToNext()
      } else if (e.key === ' ') {
        // Space would scroll the page
        e.preventDefault()

        // Held down, it would turn autoplay on and off over and over
        if (!e.repeat) {
          toggleAutoplay()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)

    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [goToNext, goToPrev, isIntroShown, toggleAutoplay])

  useEffect(() => {
    // The refs keep Strict Mode's second run, or a re-render, from counting
    // the same view again. A story still on the way counts once it's in.
    if (!isCurrentStoryIn) {
      trackedIndexRef.current = null
    } else if (currentStoryId && trackedIndexRef.current !== currentIndex) {
      trackedIndexRef.current = currentIndex
      untrackedViewsRef.current.push({
        story: currentStoryId,
        story_number: currentIndex + 1,
      })
    }

    if (!isComplete) {
      return
    }

    for (const view of untrackedViewsRef.current.splice(0)) {
      trackEvent('rewind_story_view', { ...view, story_count: stories.length })
    }

    if (currentIndex === stories.length - 1 && !hasTrackedCompleteRef.current) {
      hasTrackedCompleteRef.current = true
      trackEvent('rewind_complete', { story_count: stories.length })
    }
  }, [
    currentIndex,
    currentStoryId,
    isCurrentStoryIn,
    isComplete,
    stories.length,
  ])

  useEffect(() => {
    if (shouldRestoreFocusRef.current) {
      shouldRestoreFocusRef.current = false
      slideRef.current?.focus({ preventScroll: true })
    }
  }, [currentIndex, isIntroShown])

  // A story scrolled down on a phone doesn't leave the next one scrolled
  useEffect(() => {
    slideRef.current?.scrollTo({ top: 0 })
  }, [currentIndex])

  useSlideFade(slideRef, !!currentStory)

  const storyStep = useMemo(
    () => ({ step, registerStep }),
    [step, registerStep],
  )
  // Only re-created when the slide or stories change, so the active slide
  // doesn't re-render on each step; its statements read the step
  const slide = useMemo(
    () =>
      currentStory ? (
        <Fragment key={currentIndex}>
          {currentStory.type === 'component' ? (
            currentStory.component()
          ) : (
            // Only shows when it takes a moment. Centred in the space below the
            // progress bar, which the slide only does vertically and on wider
            // screens.
            <div className='animate-fade-in animation-delay-300 absolute inset-0 flex items-center justify-center pt-8'>
              <Loader />
            </div>
          )}
        </Fragment>
      ) : null,
    [currentIndex, currentStory],
  )

  if (!currentStory) return null

  return (
    <MotionConfig reducedMotion='user'>
      <StoryBackdrop
        srcs={currentStory.art ?? NO_ART}
        nextSrcs={stories[currentIndex + 1]?.art ?? NO_ART}
      />
      <section
        ref={sectionRef}
        // Hidden behind the intro, which covers the whole player
        className={clsx(
          'relative flex flex-1 flex-col max-sm:min-h-0',
          isIntroShown && 'invisible',
        )}
        aria-roledescription='carousel'
        aria-label={t('label')}
      >
        {/* Progress bar */}
        <div
          className='absolute -top-4 -right-0.5 -left-0.5 z-20 flex'
          inert={!!isIntroShown}
        >
          {/* As on the loading page, until the stories are all in */}
          {!isComplete && (
            <div className='flex-1 px-0.5 py-4'>
              <div className='skeleton h-1' />
            </div>
          )}
          {isComplete &&
            stories.map((_, index) => (
              <button
                key={index}
                className='group flex-1 cursor-pointer overflow-hidden px-0.5 py-4'
                onClick={() => goTo(index)}
                aria-label={t('goToStory', { index: index + 1 })}
                aria-current={index === currentIndex ? 'step' : undefined}
              >
                <span className='block h-1 overflow-hidden rounded-full bg-white/15 transition-colors group-hover:bg-white/30'>
                  {index < currentIndex ? (
                    <span className='link-dark block h-full w-full bg-white' />
                  ) : index !== currentIndex ? null : isAutoplayActive ? (
                    <motion.span
                      className='link-dark block h-full w-full bg-white'
                      style={{ scaleX: autoplayProgress, originX: 0 }}
                    />
                  ) : (
                    <span
                      className='link-dark block h-full w-full origin-left bg-white transition-transform duration-300 ease-out'
                      style={{ transform: `scaleX(${progress})` }}
                    />
                  )}
                </span>
              </button>
            ))}
        </div>

        {/* Story content with tap navigation. A carousel slide, and the taps
            do what the previous and next buttons below do. */}
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <div
          ref={slideRef}
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
          role='group'
          aria-roledescription='slide'
          aria-label={getPositionLabel(currentIndex)}
          tabIndex={-1}
          inert={!!isIntroShown}
          // A phone's screen can be shorter than a story, which then scrolls
          // between the progress bar and the buttons, fading out at the edges
          // it's scrolled past. Its padding keeps the rings and shadows at the
          // sides from being cut off.
          className='story-slide relative w-full flex-1 pt-8 outline-none select-none [-webkit-touch-callout:none] max-sm:-mx-2 max-sm:min-h-0 max-sm:w-auto max-sm:overflow-y-auto max-sm:overscroll-contain max-sm:px-2 sm:flex sm:flex-col sm:justify-center'
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onFocus={handleFocus}
          onPointerCancel={() => {
            tapStartRef.current = null
          }}
        >
          <StoryRestartContext value={restart}>
            {/* The first story starts once the intro is dismissed */}
            <StoryStepContext value={storyStep}>
              {!isIntroShown && slide}
            </StoryStepContext>
          </StoryRestartContext>
        </div>

        <div className='mt-4 flex justify-between gap-2' inert={!!isIntroShown}>
          <div className='icon-button-group'>
            <button
              className='icon-button'
              onClick={goToPrev}
              disabled={!canGoBack}
              aria-label={t('previous')}
            >
              <ChevronLeftIcon className='size-5' />
            </button>
            <button
              className='icon-button'
              onClick={toggleAutoplay}
              disabled={isAtEnd && !canGoBack}
              aria-pressed={isAutoplayActive}
              aria-label={t('autoplay')}
            >
              {isAutoplayActive ? (
                <PauseIcon className='size-5' />
              ) : (
                <PlayIcon className='size-5' />
              )}
            </button>
            <button
              className='icon-button'
              onClick={goToNext}
              disabled={!canGoForward}
              aria-label={t('next')}
            >
              <ChevronRightIcon className='size-5' />
            </button>
          </div>
          {(hasMusic || fullscreen.isSupported) && (
            <div
              className={clsx(
                'icon-button-group',
                // Full screen is only offered on wider screens
                !hasMusic && 'max-sm:hidden',
              )}
            >
              {hasMusic && (
                <button
                  ref={soundButtonRef}
                  className='icon-button'
                  onClick={toggleSound}
                  aria-pressed={isSoundAudible}
                  aria-label={t('sound')}
                >
                  {isSoundAudible ? (
                    <SpeakerWaveIcon className='size-5' />
                  ) : (
                    <SpeakerXMarkIcon className='size-5' />
                  )}
                </button>
              )}
              {hasMusic && canSetVolume && isSoundAudible && (
                <input
                  type='range'
                  className='w-20 cursor-pointer accent-white max-sm:hidden'
                  min={0}
                  max={1}
                  step={0.05}
                  value={volume}
                  aria-label={t('volume')}
                  onChange={(e) => {
                    setVolume(e.target.valueAsNumber)
                    writeStorage(VOLUME_KEY, e.target.value)
                  }}
                />
              )}
              {fullscreen.isSupported && (
                <button
                  className='icon-button max-sm:hidden'
                  onClick={fullscreen.toggle}
                  aria-pressed={fullscreen.isFullscreen}
                  aria-label={t('fullscreen')}
                >
                  {fullscreen.isFullscreen ? (
                    <ArrowsPointingInIcon className='size-5' />
                  ) : (
                    <ArrowsPointingOutIcon className='size-5' />
                  )}
                </button>
              )}
            </div>
          )}
        </div>

        <div className='sr-only' aria-live='polite' aria-atomic='true'>
          {announcement}
        </div>
      </section>

      {isIntroShown && (
        <StoriesIntro buttonRef={introButtonRef} onDismiss={dismissIntro} />
      )}
    </MotionConfig>
  )
}
