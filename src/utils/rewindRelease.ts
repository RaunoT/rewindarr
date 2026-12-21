import { Settings } from '@/types/settings'
import fs from 'fs/promises'
import path from 'path'
import { EmailRecipient, getEmailRecipients } from './emailRecipients'
import { SendError, SendReport, sendRewindEmails } from './emailSend'
import { getErrorCode, replaceFile } from './files'
import getSettings from './getSettings'
import { isMailServerSet } from './mailer'
import {
  getDueReleaseYear,
  getLatestReleaseYear,
  getSendableReleaseYear,
  isReleaseEmailOn,
  ReleaseSettings,
} from './rewindReleaseSchedule'

export const REWIND_EMAILS_STATE_PATH = path.join(
  process.cwd(),
  'config/rewind-emails.json',
)

export type RewindEmailsRun = {
  // ISO 8601, when it went out
  at: string
  year: number
  sent: number
  failed: number
  skipped: number
  // Set when nothing could be sent
  error?: SendError
}

// Who got an edition's invite, by user ID, with when (ISO 8601)
export type RewindInvitesSent = {
  year: number
  users: Record<string, string>
}

type RewindEmailsState = {
  // The last edition whose invites went out, or were passed over because the
  // emails were turned on after it came out
  handledYear: number | null
  lastRun: RewindEmailsRun | null
  // The latest edition's, for the settings to show. Null in files from
  // before it was kept.
  sent: RewindInvitesSent | null
}

const EMPTY_STATE: RewindEmailsState = {
  handledYear: null,
  lastRun: null,
  sent: null,
}

export async function readRewindEmailsState(): Promise<RewindEmailsState> {
  try {
    const saved = JSON.parse(
      await fs.readFile(REWIND_EMAILS_STATE_PATH, 'utf-8'),
    )

    return { ...EMPTY_STATE, ...saved }
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      console.error(
        '[REWIND EMAILS] - Unable to read the Rewind emails state!',
        error,
      )
    }

    return EMPTY_STATE
  }
}

// The later of two handled editions, so a save or a slow run never makes an
// edition that went out due again
function laterYear(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.max(a, b)
}

async function writeRewindEmailsState(state: RewindEmailsState) {
  await replaceFile(
    REWIND_EMAILS_STATE_PATH,
    `${JSON.stringify(state, undefined, 2)}\n`,
  )
}

// An edition that came out before they were turned on isn't sent late, so the
// first invites go out with the next one
export async function passOverReleasedRewind(
  settings: ReleaseSettings,
  now: Date = new Date(),
): Promise<void> {
  const state = await readRewindEmailsState()

  await writeRewindEmailsState({
    ...state,
    handledYear: laterYear(
      state.handledYear,
      getLatestReleaseYear(settings, now),
    ),
  })
}

// Who got the edition's invite, by user ID, with when
export function getSentInvites(
  state: RewindEmailsState,
  year: number,
): Record<string, string> {
  return state.sent?.year === year ? state.sent.users : {}
}

const globalForRewindEmails = globalThis as typeof globalThis & {
  rewindarrRewindEmails?: { isRunning: boolean }
}

// Why the invites couldn't be sent when asked for, as a key of the
// Settings.Email messages
export type InviteSendError =
  | SendError
  | 'invitesOff'
  | 'invitesClosed'
  | 'invitesSending'

export type InviteReport =
  | Extract<SendReport, { status: 'done' }>
  | { status: 'error'; error: InviteSendError }

// One send at a time, whether it's the release day's or asked for, so a
// second press or the release day mid-send doesn't email everyone twice
async function withLock(
  send: () => Promise<InviteReport>,
): Promise<InviteReport> {
  const lock = (globalForRewindEmails.rewindarrRewindEmails ??= {
    isRunning: false,
  })

  if (lock.isRunning) {
    return { status: 'error', error: 'invitesSending' }
  }

  lock.isRunning = true

  try {
    return await send()
  } finally {
    lock.isRunning = false
  }
}

// Sends the edition's invite to everyone on the list, or the users picked
// from it, and keeps who got it
async function sendInvites(
  settings: Settings,
  year: number,
  pick: (recipients: EmailRecipient[]) => string[] = (recipients) =>
    recipients.map(({ id }) => id),
): Promise<SendReport> {
  const userIds = pick(
    (await getEmailRecipients(settings)).filter(
      ({ address, isInvited }) => address && isInvited,
    ),
  )

  if (!userIds.length) {
    return { status: 'done', outcomes: [] }
  }

  const report = await sendRewindEmails(settings, userIds)

  if (report.status === 'done') {
    const at = new Date().toISOString()
    const gotIt = report.outcomes.filter(({ status }) => status === 'sent')

    if (gotIt.length) {
      // Read again, as a save can pass the edition over while it ran
      const latest = await readRewindEmailsState()

      await writeRewindEmailsState({
        ...latest,
        sent: {
          year,
          users: {
            ...getSentInvites(latest, year),
            ...Object.fromEntries(gotIt.map(({ userId }) => [userId, at])),
          },
        },
      })
    }
  }

  return report
}

// Keeps how a send for everyone went, and whether the edition's done with
async function recordRun(year: number, report: SendReport) {
  // Nothing went out, so it's tried again at the next check while the
  // edition is new. While the history is read, that's expected.
  if (report.status === 'error') {
    if (report.error !== 'historyReading') {
      console.error(
        `[REWIND EMAILS] - Unable to send the invites (${report.error}), trying again later.`,
      )
      await writeRewindEmailsState({
        ...(await readRewindEmailsState()),
        lastRun: {
          at: new Date().toISOString(),
          year,
          sent: 0,
          failed: 0,
          skipped: 0,
          error: report.error,
        },
      })
    }

    return
  }

  const count = (status: string) =>
    report.outcomes.filter((outcome) => outcome.status === status).length
  const lastRun: RewindEmailsRun = {
    at: new Date().toISOString(),
    year,
    sent: count('sent'),
    failed: count('failed'),
    skipped: count('skipped'),
  }
  const failures = report.outcomes.filter(
    (outcome) => outcome.status === 'failed',
  )

  // As with the newsletter, an unreachable mail server is tried again, as
  // nobody got one yet
  if (
    !lastRun.sent &&
    failures.length &&
    failures.every((outcome) => outcome.reason === 'mailUnableToConnect')
  ) {
    console.error(
      `[REWIND EMAILS] - Unable to send any of ${lastRun.failed}, trying again later.`,
    )
    await writeRewindEmailsState({
      ...(await readRewindEmailsState()),
      lastRun,
    })

    return
  }

  console.log(
    `[REWIND EMAILS] - Sent ${lastRun.sent}, failed ${lastRun.failed}, skipped ${lastRun.skipped}.`,
  )

  const latest = await readRewindEmailsState()

  await writeRewindEmailsState({
    ...latest,
    handledYear: laterYear(latest.handledYear, year),
    lastRun,
  })
}

// On the release day
export async function checkRewindRelease(now: Date = new Date()) {
  const settings = getSettings()

  if (
    !settings.setupComplete ||
    !isReleaseEmailOn(settings) ||
    !isMailServerSet(settings.email)
  ) {
    return
  }

  const year = getDueReleaseYear(
    settings,
    (await readRewindEmailsState()).handledYear,
    now,
  )

  if (year === null) {
    return
  }

  // While another send runs, it's checked again later
  try {
    await withLock(async () => {
      const report = await sendInvites(settings, year)

      await recordRun(year, report)

      return report
    })
  } catch (error) {
    console.error('[REWIND EMAILS] - Unable to send the invites!', error)
  }
}

// The edition an invite can be sent for now, asked for by an admin, or why
// not
async function getAskedYear(
  settings: Settings,
  now: Date,
): Promise<number | InviteSendError> {
  if (!isReleaseEmailOn(settings)) {
    return 'invitesOff'
  }

  if (!isMailServerSet(settings.email)) {
    return 'mailServerMissing'
  }

  return getSendableReleaseYear(settings, now) ?? 'invitesClosed'
}

// The edition's invite, now, to everyone on the list, whether or not they
// got it: for an edition that was out before the invites were turned on.
// Only to the users the admin confirmed, so someone put on the list after
// the confirmation showed isn't emailed without having been named.
export async function sendAllInvites(
  confirmedIds: string[],
  now: Date = new Date(),
): Promise<InviteReport> {
  const settings = getSettings()
  const year = await getAskedYear(settings, now)

  if (typeof year !== 'number') {
    return { status: 'error', error: year }
  }

  return withLock(async () => {
    const report = await sendInvites(settings, year, (recipients) =>
      recipients
        .filter(({ id }) => confirmedIds.includes(id))
        .map(({ id }) => id),
    )

    await recordRun(year, report)

    return report
  })
}

// The edition's invite to one user on the list, whether or not they got it,
// for one that was lost
export async function sendInvite(
  userId: string,
  now: Date = new Date(),
): Promise<InviteReport> {
  const settings = getSettings()
  const year = await getAskedYear(settings, now)

  if (typeof year !== 'number') {
    return { status: 'error', error: year }
  }

  return withLock(() =>
    sendInvites(settings, year, (recipients) =>
      recipients.some(({ id }) => id === userId) ? [userId] : [],
    ),
  )
}
