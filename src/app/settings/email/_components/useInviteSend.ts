'use client'

import { toastQueue } from '@/components/Toasts'
import { useTranslations } from 'next-intl'
import { useTransition } from 'react'
import type { InviteActionResult } from '../_actions/sendEmails'

// What a send of Rewind invites leaves for the form to show
export type InviteSendDone = Pick<InviteActionResult, 'sent' | 'lastRun'>

// Sends Rewind invites with an action, and says how it went in a toast
export default function useInviteSend(onDone: (done: InviteSendDone) => void) {
  const tSettings = useTranslations('Settings')
  const [isSending, startSending] = useTransition()

  function send(action: () => Promise<InviteActionResult>) {
    startSending(async () => {
      const result = await action().catch((): InviteActionResult => ({
        status: 'error',
        message: tSettings('genericError'),
      }))

      onDone({ sent: result.sent, lastRun: result.lastRun })
      toastQueue.add(
        { message: result.message, status: result.status },
        // Errors stay until dismissed, so they can be read
        result.status === 'success' ? { timeout: 5000 } : undefined,
      )
    })
  }

  return { isSending, send }
}
