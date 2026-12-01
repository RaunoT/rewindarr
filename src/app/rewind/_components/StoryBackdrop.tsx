'use client'

import usePrefersReducedMotion from '@/hooks/usePrefersReducedMotion'
import { instantTransition } from '@/utils/motion'
import clsx from 'clsx'
import { AnimatePresence, motion } from 'motion/react'
import Image, { getImageProps } from 'next/image'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  blurPixels,
  getArtDimming,
  getBlurRadius,
  getVisibleArea,
  WHITE_ART_DIMMING,
} from './storyArt'

type Props = {
  // The story's art, tried in turn, and the next story's. Empty without any.
  srcs: string[]
  nextSrcs: string[]
}

// Blurred to its colours, so a small image does
const SIZES = '5rem'
// The blur's radius in pixels, and how much the art is scaled up from the
// middle, so the blur's faded edges are cut off
const BLUR = 40
const SCALE = 1.5
// Drawn and blurred once at low resolution so WebKit isn't running a full-screen
// blur filter on every frame
const MAX_CANVAS_SIZE = 128
const FADE = { duration: 0.8, ease: 'easeInOut' } as const
// Enough pixels to find the art's brightest part
const SAMPLE_SIZE = 64

// Only the part of the art that shows counts. The art is drawn whole first,
// as browsers disagree on what part of a responsive image a crop refers to.
function measureDimming(
  image: HTMLImageElement,
  cardWidth: number,
  cardHeight: number,
): { value: number; isReadable: boolean } {
  try {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })
    const art = {
      width: SAMPLE_SIZE,
      height: Math.max(
        Math.round((SAMPLE_SIZE * image.naturalHeight) / image.naturalWidth),
        1,
      ),
    }
    const area = getVisibleArea(
      art,
      { width: cardWidth, height: cardHeight },
      SCALE,
      BLUR,
    )

    if (!context) {
      return { value: WHITE_ART_DIMMING, isReadable: false }
    }

    canvas.width = art.width
    canvas.height = art.height
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, art.width, art.height)

    // Rounded outwards, so no part that shows is left out
    const left = Math.floor(area.x)
    const top = Math.floor(area.y)

    return {
      value: getArtDimming(
        context.getImageData(
          left,
          top,
          Math.ceil(area.x + area.width) - left,
          Math.ceil(area.y + area.height) - top,
        ).data,
      ),
      isReadable: true,
    }
  } catch {
    // Art from another origin can't be read, so it's dimmed as if white
    return { value: WHITE_ART_DIMMING, isReadable: false }
  }
}

function drawBlurredBackdrop(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  cardWidth: number,
  cardHeight: number,
): boolean {
  try {
    const scaleToCanvas = Math.min(
      1,
      MAX_CANVAS_SIZE / Math.max(cardWidth, cardHeight),
    )
    const width = Math.max(1, Math.round(cardWidth * scaleToCanvas))
    const height = Math.max(1, Math.round(cardHeight * scaleToCanvas))
    const context = canvas.getContext('2d', { willReadFrequently: true })

    if (!context) {
      return false
    }

    canvas.width = width
    canvas.height = height

    const cover = Math.max(
      width / image.naturalWidth,
      height / image.naturalHeight,
    )
    const drawWidth = image.naturalWidth * cover * SCALE
    const drawHeight = image.naturalHeight * cover * SCALE
    const drawX = (width - drawWidth) / 2
    const drawY = (height - drawHeight) / 2

    context.imageSmoothingQuality = 'high'
    context.drawImage(image, drawX, drawY, drawWidth, drawHeight)

    const frame = context.getImageData(0, 0, width, height)

    blurPixels(
      frame.data,
      width,
      height,
      getBlurRadius(BLUR * SCALE * scaleToCanvas),
    )
    context.putImageData(frame, 0, 0)

    return true
  } catch {
    return false
  }
}

type ArtProps = {
  src: string
  isInstant: boolean
  onError: () => void
}

// Fades in once it has loaded, been measured and blurred, so it never shows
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
  const [dimming, setDimming] = useState<{
    value: number
    isInstant: boolean
  } | null>(null)
  const [useCssFallback, setUseCssFallback] = useState(false)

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

    const measured = measureDimming(image, cardWidth, cardHeight)
    const canvas = canvasRef.current
    const drew =
      measured.isReadable &&
      canvas !== null &&
      drawBlurredBackdrop(canvas, image, cardWidth, cardHeight)

    if (!drew) {
      setUseCssFallback(true)
    }

    const previous = dimmingRef.current

    dimmingRef.current = measured.value
    setDimming({
      value: measured.value,
      isInstant: previous !== null && measured.value > previous,
    })
  }, [])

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
      animate={{ opacity: dimming === null ? 0 : 1 }}
      exit={{ opacity: 0 }}
      transition={isInstant ? instantTransition : FADE}
    >
      {useCssFallback ? (
        <Image
          fill
          className='object-cover'
          style={{ filter: `blur(${BLUR}px)`, scale: SCALE }}
          alt=''
          src={src}
          sizes={SIZES}
        />
      ) : (
        <canvas ref={canvasRef} className='absolute inset-0 size-full' />
      )}
      <div
        className={clsx(
          'absolute inset-0 bg-black',
          !dimming?.isInstant &&
            'transition-opacity duration-700 motion-reduce:transition-none',
        )}
        style={{ opacity: dimming?.value ?? 1 }}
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
