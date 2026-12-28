'use client'

import FadeInImage from '@/components/FadeInImage'
import ImageFallback from '@/components/ImageFallback'
import { getInitials } from '@/utils/formatting'
import { getImageProxyUrl } from '@/utils/imageProxy'
import { useState } from 'react'

type Props = {
  src?: string | null
  name: string
  alt?: string
  sizes: string
  preload?: boolean
  // Shown as it loads, without the placeholder and fade-in
  isInstant?: boolean
}

// Fills its parent, which sets the size and shape. Accounts and people without
// a picture get their initials, like a contact without a photo. The image proxy
// turns away the coloured letters Plex generates for them, so those fall back
// too. TMDB's portraits load directly, like its posters.
export default function Avatar({
  src,
  name,
  alt = '',
  sizes,
  preload,
  isInstant,
}: Props) {
  const imageSrc = !src
    ? null
    : src.startsWith('https://image.tmdb.org')
      ? src
      : getImageProxyUrl(src)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)

  if (!imageSrc || failedSrc === imageSrc) {
    return (
      <ImageFallback alt={alt}>
        <span className='text-[40cqw] leading-none'>{getInitials(name)}</span>
      </ImageFallback>
    )
  }

  return (
    <FadeInImage
      hasPlaceholder
      // Let the browser cache empty avatar responses without Next/image.
      unoptimized={imageSrc.startsWith('/api/image?')}
      isInstant={isInstant}
      className='object-cover object-top'
      alt={alt}
      src={imageSrc}
      sizes={sizes}
      onError={() => setFailedSrc(imageSrc)}
      preload={preload}
    />
  )
}
