'use client'

import usePrefersReducedMotion from '@/hooks/usePrefersReducedMotion'
import { instantTransition } from '@/utils/motion'
import clsx from 'clsx'
import { AnimatePresence, motion } from 'motion/react'
import Image, { getImageProps } from 'next/image'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  BACKDROP_BLUR,
  BACKDROP_SCALE,
  renderBackdropFrame,
  WHITE_ART_DIMMING,
} from './storyArt'

type Props = {
  // The story's art, tried in turn, and the next story's. Empty without any.
  srcs: string[]
  nextSrcs: string[]
}

// Blurred to its colours, so a small image does
const SIZES = '5rem'
const FADE = { duration: 0.8, ease: 'easeInOut' } as const

type ArtProps = {
  src: string
  isInstant: boolean
  onError: () => void
}

type RenderedBackdrop = {
  frame: ImageData | null
  dimming: number
  isInstant: boolean
  useCssFallback: boolean
}

// Fades in once it has loaded, been blurred and measured, so it never shows
// half drawn or too bright
function Art({ src, isInstant, onError }: ArtProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const dimmingRef = useRef<number | null>(null)
  const lastSizeRef = useRef<{ width: number; height: number } | null>(null)
  const onErrorRef = useRef(onError)
  // More dimming applies at once, so the text never sits on art brighter than
  // it allows, while less fades in
  const [rendered, setRendered] = useState<RenderedBackdrop | null>(null)

  useEffect(() => {
    onErrorRef.current = onError
  }, [onError])

  const render = useCallback(() => {
    const container = containerRef.current
    const image = imageRef.current

    if (!container || !image?.complete || !image.naturalWidth) {
      return
    }

    const cardWidth = container.clientWidth
    const cardHeight = container.clientHeight

    if (!cardWidth || !cardHeight) {
      return
    }

    if (
      lastSizeRef.current?.width === cardWidth &&
      lastSizeRef.current?.height === cardHeight
    ) {
      return
    }

    lastSizeRef.current = { width: cardWidth, height: cardHeight }

    const displayContext = canvasRef.current?.getContext('2d')
    const result = displayContext
      ? renderBackdropFrame(image, cardWidth, cardHeight)
      : null

    if (!result) {
      dimmingRef.current = WHITE_ART_DIMMING
      setRendered({
        frame: null,
        dimming: WHITE_ART_DIMMING,
        isInstant: true,
        useCssFallback: true,
      })

      return
    }

    const previous = dimmingRef.current

    dimmingRef.current = result.dimming
    setRendered({
      frame: result.imageData,
      dimming: result.dimming,
      isInstant: previous !== null && result.dimming > previous,
      useCssFallback: false,
    })
  }, [])

  // Commit canvas pixels together with the matching dimming overlay in one paint
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const frame = rendered?.frame

    if (!canvas || !frame) {
      return
    }

    const context = canvas.getContext('2d')

    if (!context) {
      return
    }

    canvas.width = frame.width
    canvas.height = frame.height
    context.putImageData(frame, 0, 0)
  }, [rendered])

  useEffect(() => {
    let isCancelled = false

    const { props } = getImageProps({
      fill: true,
      alt: '',
      src,
      sizes: SIZES,
    })
    const image = new window.Image()

    image.onload = () => {
      if (isCancelled) {
        return
      }

      imageRef.current = image
      lastSizeRef.current = null
      render()
    }

    image.onerror = () => {
      if (!isCancelled) {
        onErrorRef.current()
      }
    }

    image.decoding = 'async'
    image.sizes = props.sizes ?? ''
    image.srcset = props.srcSet ?? ''
    image.src = props.src

    return () => {
      isCancelled = true
      image.onload = null
      image.onerror = null
      imageRef.current = null
    }
  }, [src, render])

  // How much of the art shows depends on the card's shape, which changes in
  // full screen
  const useCssFallback = rendered?.useCssFallback ?? false

  useEffect(() => {
    const container = containerRef.current

    if (!container || useCssFallback) {
      return
    }

    const observer = new ResizeObserver(render)

    observer.observe(container)

    return () => observer.disconnect()
  }, [render, useCssFallback])

  return (
    <motion.div
      ref={containerRef}
      className='absolute inset-0'
      initial={{ opacity: 0 }}
      animate={{ opacity: rendered === null ? 0 : 1 }}
      exit={{ opacity: 0 }}
      transition={isInstant ? instantTransition : FADE}
    >
      {useCssFallback ? (
        <Image
          fill
          className='object-cover'
          style={{ filter: `blur(${BACKDROP_BLUR}px)`, scale: BACKDROP_SCALE }}
          alt=''
          src={src}
          sizes={SIZES}
          onError={onError}
        />
      ) : (
        <canvas ref={canvasRef} className='absolute inset-0 size-full' />
      )}
      <div
        className={clsx(
          'absolute inset-0 bg-black',
          !rendered?.isInstant &&
            'transition-opacity duration-700 motion-reduce:transition-none',
        )}
        style={{ opacity: rendered?.dimming ?? 1 }}
      />
    </motion.div>
  )
}

// The art of the title a story is about, behind the story and the snow. It
// fills the card, which fills the screen on phones and in full screen.
export default function StoryBackdrop({ srcs, nextSrcs }: Props) {
  const shouldReduceMotion = usePrefersReducedMotion()
  const [failedSrcs, setFailedSrcs] = useState<string[]>([])
  const src = srcs.find((source) => !failedSrcs.includes(source))
  const nextSrc = nextSrcs.find((source) => !failedSrcs.includes(source))

  // Loaded ahead, so the next story's art is there to fade in
  useEffect(() => {
    if (!nextSrc) {
      return
    }

    const { props } = getImageProps({
      fill: true,
      alt: '',
      src: nextSrc,
      sizes: SIZES,
    })
    const image = new window.Image()

    image.fetchPriority = 'low'
    image.sizes = props.sizes ?? ''
    image.srcset = props.srcSet ?? ''
    image.src = props.src
  }, [nextSrc])

  return (
    <div
      aria-hidden='true'
      className='pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit]'
    >
      <AnimatePresence>
        {src && (
          <Art
            key={src}
            src={src}
            isInstant={shouldReduceMotion}
            onError={() => setFailedSrcs((failed) => [...failed, src])}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
