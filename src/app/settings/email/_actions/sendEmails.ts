'use server'

import { canManageEmail } from '@/lib/access'
import { authOptions } from '@/lib/auth'
import { buildTestEmail } from '@/utils/emailContent'
import { getEmailIntl } from '@/utils/emailIntl'
import { isEmailAddress } from '@/utils/emailRecipients'
import { SendOutcome, SendReport, sendNewsletter } from '@/utils/emailSend'
import getSettings from '@/utils/getSettings'
import { isMailServerSet, restoreMailPassword, sendEmail } from '@/utils/mailer'
import {
  getLatestSendTime,
  getNewsletterPeriod,
} from '@/utils/newsletterSchedule'
import {
  getSentInvites,
  InviteReport,
  readRewindEmailsState,
  RewindEmailsRun,
  sendInvite,
  sendAllInvites,
} from '@/utils/rewindRelease'
import { getSendableReleaseYear } from '@/utils/rewindReleaseSchedule'
import { getServerSession } from 'next-auth'
import { getTranslations } from 'next-intl/server'
import { readMailServerForm } from './emailForm'

export type SendActionResult = {
  status: 'success' | 'error'
  message: string
  outcomes?: SendOutcome[]
}

// After a Rewind invite send, for the form to show without reading the page
// again, which would start its unsaved changes over
export type InviteActionResult = SendActionResult & {
  // Who got the edition's invite, by user ID, with when
  sent?: Record<string, string>
  lastRun?: RewindEmailsRun | null
}

async function deny(): Promise<SendActionResult> {
  const t = await getTranslations('Settings')

  return { status: 'error', message: t('genericError') }
}

// Sent with what's in the form, before it's saved, like the connection tests
export async function sendTestEmail(
  fields: [string, string][],
  to: string,
): Promise<SendActionResult> {
  if (!(await canManageEmail())) {
    return deny()
  }

  const t = await getTranslations('Settings.Email')
  const formData = new FormData()

  for (const [name, value] of fields) {
    formData.append(name, value)
  }

  const settings = getSettings()
  const server = restoreMailPassword(
    readMailServerForm(formData),
    settings.email,
  )

  if (!server) {
    return { status: 'error', message: t('reenterPassword') }
  }

  if (!isMailServerSet(server)) {
    return { status: 'error', message: t('mailServerMissing') }
  }

  if (!isEmailAddress(to)) {
    return { status: 'error', message: t('addressError') }
  }

  const intl = await getEmailIntl(settings.email.locale)
  const result = await sendEmail(server, buildTestEmail(settings, intl, to))

  return result.status === 'sent'
    ? { status: 'success', message: t('testSent', { address: to }) }
    : { status: 'error', message: t(result.error) }
}

async function toResult(
  report: SendReport | InviteReport,
): Promise<SendActionResult> {
  const t = await getTranslations('Settings.Email')

  if (report.status === 'error') {
    return { status: 'error', message: t(report.error) }
  }

  const count = (status: SendOutcome['status']) =>
    report.outcomes.filter((outcome) => outcome.status === status).length
  const sent = count('sent')
  const failed = count('failed')
  const skipped = count('skipped')

  return {
    status: failed || !sent ? 'error' : 'success',
    message: t('sendSummary', { sent, failed, skipped }),
    outcomes: report.outcomes,
  }
}

// The signed-in admin's own newsletter for the last period, sent to them
export async function sendNewsletterToMe(): Promise<SendActionResult> {
  if (!(await canManageEmail())) {
    return deny()
  }

  const session = await getServerSession(authOptions)
  const settings = getSettings()

  if (!session?.user.id) {
    return deny()
  }

  const period = getNewsletterPeriod(
    settings.email,
    getLatestSendTime(settings.email, new Date()),
  )

  return toResult(
    await sendNewsletter(settings, period, {
      userIds: [session.user.id],
      // The one they signed in with, where there's no other
      fallbackAddress: session.user.email ?? undefined,
    }),
  )
}

async function toInviteResult(
  report: InviteReport,
): Promise<InviteActionResult> {
  const settings = getSettings()
  const year = getSendableReleaseYear(settings, new Date())
  const state = await readRewindEmailsState()

  return {
    ...(await toResult(report)),
    sent: year === null ? {} : getSentInvites(state, year),
    lastRun: state.lastRun,
  }
}

// The latest Rewind's invite to everyone on the list, of the users the
// confirmation named
export async function sendInvitesNow(
  userIds: string[],
): Promise<InviteActionResult> {
  if (
    !(await canManageEmail()) ||
    !Array.isArray(userIds) ||
    !userIds.every((id) => typeof id === 'string')
  ) {
    return deny()
  }

  return toInviteResult(await sendAllInvites(userIds))
}

// The latest Rewind's invite to one user on the list, again if they got it
export async function sendInviteTo(
  userId: string,
): Promise<InviteActionResult> {
  if (!(await canManageEmail())) {
    return deny()
  }

  return toInviteResult(await sendInvite(userId))
}
