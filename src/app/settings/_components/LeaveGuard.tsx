'use client'

import ConfirmDialog from '@/components/ConfirmDialog'
import { getLeavingPath, setLeaveGuard } from '@/utils/unsavedChanges'
import { useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'

type Props = {
  isActive: boolean
}

// Asks before leaving a page with unsaved changes. The browser asks itself on
// a reload, on closing the tab and on leaving the app. App Router has no way
// to hold a navigation, so clicks on links in the app are caught before Next
// sees them, and menus that navigate ask through guardLeave.
export default function LeaveGuard({ isActive }: Props) {
  const t = useTranslations('Settings')
  const router = useRouter()
  const [pendingLeave, setPendingLeave] = useState<(() => unknown) | null>(null)
  // Once leaving is confirmed, a reload it causes doesn't ask again
  const isLeavingRef = useRef(false)

  // A save that finishes while it asks leaves nothing to lose
  if (!isActive && pendingLeave) {
    setPendingLeave(null)
  }

  useEffect(() => {
    if (!isActive) {
      return
    }

    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (isLeavingRef.current) {
        return
      }

      event.preventDefault()
      // Safari only asks with this set
      event.returnValue = ''
    }

    function handleClick(event: MouseEvent) {
      const link =
        event.target instanceof Element
          ? event.target.closest<HTMLAnchorElement>('a[href]')
          : null

      if (!link || event.defaultPrevented) {
        return
      }

      const path = getLeavingPath(
        {
          href: link.href,
          target: link.target,
          isDownload: link.hasAttribute('download'),
          isDisabled: link.getAttribute('aria-disabled') === 'true',
          button: event.button,
          hasModifier:
            event.metaKey || event.ctrlKey || event.shiftKey || event.altKey,
        },
        new URL(window.location.href),
      )

      if (!path) {
        return
      }

      // Captured on the document, before the link's own handler navigates
      event.preventDefault()
      event.stopPropagation()
      setPendingLeave(() => () => router.push(path))
    }

    setLeaveGuard((leave) => setPendingLeave(() => leave))
    window.addEventListener('beforeunload', handleBeforeUnload)
    document.addEventListener('click', handleClick, true)

    return () => {
      setLeaveGuard(null)
      window.removeEventListener('beforeunload', handleBeforeUnload)
      document.removeEventListener('click', handleClick, true)
    }
  }, [isActive, router])

  async function leave() {
    const proceed = pendingLeave

    isLeavingRef.current = true
    setPendingLeave(null)

    try {
      await proceed?.()
    } finally {
      // Still here, so leaving didn't happen, or happened within the app
      isLeavingRef.current = false
    }
  }

  return (
    // Staying is the safe answer
    <ConfirmDialog
      isOpen={!!pendingLeave}
      title={t('leaveTitle')}
      description={t('leaveDescription')}
      cancelLabel={t('stay')}
      confirmLabel={t('leave')}
      onCancel={() => setPendingLeave(null)}
      onConfirm={leave}
    />
  )
}
