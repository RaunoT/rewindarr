'use client'

import ConfirmDialog from '@/components/ConfirmDialog'
import type { EmailRecipient } from '@/utils/emailRecipients'
import { useFormatter, useTranslations } from 'next-intl'
import { use, useId, useState } from 'react'
import { useHasUnsavedChanges } from '../../_components/SettingsForm'
import { sendInvitesNow } from '../_actions/sendEmails'
import useInviteSend, { InviteSendDone } from './useInviteSend'

type Props = {
  // As saved, which the send goes by
  recipients: Promise<EmailRecipient[] | null>
  year: number
  // Who got this year's invite, by user ID, with when (ISO 8601)
  sent: Record<string, string>
  onSent: (done: InviteSendDone) => void
}

// This year's invite to everyone on the list, now, for an edition that was
// out before the invites were turned on. One user's is sent from their row.
export default function InviteSendNow({
  recipients: request,
  year,
  sent,
  onSent,
}: Props) {
  const t = useTranslations('Settings.Email')
  const format = useFormatter()
  const recipients = use(request)
  const [isAsking, setIsAsking] = useState(false)
  const { isSending, send } = useInviteSend(onSent)
  // The send goes by the saved list, so an unsaved change to it would be
  // left out
  const hasUnsavedChanges = useHasUnsavedChanges()
  const unsavedId = useId()
  // Who the send goes to, worked out the same way as on the server
  const listed =
    recipients?.filter(({ address, isInvited }) => address && isInvited) ?? []

  if (!listed.length) {
    return null
  }

  return (
    <>
      <button
        type='button'
        className='button button-sm button--glass'
        onClick={() => setIsAsking(true)}
        disabled={isSending || hasUnsavedChanges}
        aria-describedby={hasUnsavedChanges ? unsavedId : undefined}
      >
        {isSending ? t('sending') : t('sendNow')}
      </button>
      {hasUnsavedChanges && (
        <p id={unsavedId} className='text-neutral-400'>
          {t('sendNowUnsaved')}
        </p>
      )}
      <ConfirmDialog
        isOpen={isAsking}
        title={t('sendNowTitle', { year })}
        description={t('sendNowDescription', { count: listed.length })}
        cancelLabel={t('cancel')}
        confirmLabel={t('send')}
        onCancel={() => setIsAsking(false)}
        onConfirm={() => {
          setIsAsking(false)
          send(() => sendInvitesNow(listed.map(({ id }) => id)))
        }}
      >
        {/* By name, with who's getting it again */}
        <ul className='max-h-48 overflow-y-auto rounded-xl bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10 ring-inset'>
          {listed.map(({ id, name }) => (
            <li key={id} className='flex items-baseline gap-3 py-0.5'>
              <span className='min-w-0 flex-1 truncate'>{name}</span>
              {sent[id] && (
                <span className='shrink-0 text-xs text-neutral-400'>
                  {t('inviteReceived', {
                    date: format.dateTime(new Date(sent[id]), {
                      day: 'numeric',
                      month: 'short',
                    }),
                  })}
                </span>
              )}
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </>
  )
}
