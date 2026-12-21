import { Settings } from '@/types/settings'
import { cloneDeep } from 'lodash'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from './constants'
import { EmailRecipient, getEmailRecipients } from './emailRecipients'
import { sendRewindEmails } from './emailSend'
import getSettings from './getSettings'
import {
  checkRewindRelease,
  readRewindEmailsState,
  sendInvite,
  sendAllInvites,
} from './rewindRelease'

// The saved state, as the file would hold it
const file = vi.hoisted(() => ({ content: null as string | null }))

vi.mock('./getSettings', () => ({ default: vi.fn() }))
vi.mock('./emailRecipients', () => ({ getEmailRecipients: vi.fn() }))
vi.mock('./emailSend', () => ({ sendRewindEmails: vi.fn() }))
vi.mock('./mailer', () => ({ isMailServerSet: () => true }))
vi.mock('./files', () => ({
  getErrorCode: () => 'ENOENT',
  replaceFile: vi.fn(async (_path: string, content: string) => {
    file.content = content
  }),
}))
vi.mock('fs/promises', () => ({
  default: {
    readFile: vi.fn(async () =>
      file.content === null
        ? Promise.reject(new Error())
        : Promise.resolve(file.content),
    ),
  },
}))

function recipient(
  id: string,
  fields: Partial<EmailRecipient> = {},
): EmailRecipient {
  return {
    id,
    name: id,
    thumb: null,
    customAddress: '',
    foundAddress: `${id}@example.com`,
    address: `${id}@example.com`,
    isSubscribed: true,
    isInvited: true,
    ...fields,
  }
}

function save(state: object) {
  file.content = JSON.stringify(state)
}

// The day after the 2026 edition's release day
const RELEASED = new Date(2026, 11, 2, 12)

let settings: Settings

beforeEach(() => {
  file.content = null
  settings = cloneDeep(DEFAULT_SETTINGS)
  settings.setupComplete = true
  settings.rewind.isReleaseEmailActive = true
  vi.mocked(getSettings).mockReturnValue(settings)
  vi.mocked(getEmailRecipients).mockResolvedValue([
    recipient('1'),
    recipient('2', { isInvited: false }),
    recipient('3', { address: '' }),
    recipient('4', { isSubscribed: false }),
  ])
  vi.mocked(sendRewindEmails).mockReset()
  // Each user asked for gets theirs
  vi.mocked(sendRewindEmails).mockImplementation(async (_, userIds) => ({
    status: 'done',
    outcomes: userIds.map((userId) => ({
      userId,
      name: userId,
      status: 'sent',
    })),
  }))
})

describe('checkRewindRelease', () => {
  it('invites the users with an address who get the invites', async () => {
    await checkRewindRelease(RELEASED)

    expect(sendRewindEmails).toHaveBeenCalledWith(settings, ['1', '4'])
  })

  it('keeps who got one, and that the edition went out', async () => {
    await checkRewindRelease(RELEASED)

    const state = await readRewindEmailsState()

    expect(state.handledYear).toBe(2026)
    expect(Object.keys(state.sent?.users ?? {})).toEqual(['1', '4'])
    expect(state.sent?.year).toBe(2026)
    expect(state.lastRun).toMatchObject({ year: 2026, sent: 2, failed: 0 })
  })

  it('sends to everyone on the list, whether or not they got it', async () => {
    save({
      handledYear: 2025,
      lastRun: null,
      sent: { year: 2026, users: { 1: '2026-12-01T09:00:00.000Z' } },
    })

    await checkRewindRelease(RELEASED)

    expect(sendRewindEmails).toHaveBeenCalledWith(settings, ['1', '4'])
  })

  it("doesn't keep the ones that failed as sent", async () => {
    vi.mocked(sendRewindEmails).mockResolvedValue({
      status: 'done',
      outcomes: [
        { userId: '1', name: '1', status: 'sent' },
        { userId: '4', name: '4', status: 'failed', reason: 'mailRejected' },
      ],
    })

    await checkRewindRelease(RELEASED)

    const state = await readRewindEmailsState()

    expect(Object.keys(state.sent?.users ?? {})).toEqual(['1'])
  })
})

describe('sendAllInvites', () => {
  it('sends an edition that was passed over', async () => {
    save({ handledYear: 2026, lastRun: null })

    const report = await sendAllInvites(['1', '4'], RELEASED)

    expect(report.status).toBe('done')
    expect(sendRewindEmails).toHaveBeenCalledWith(settings, ['1', '4'])
  })

  it('sends to everyone on the list, whether or not they got it', async () => {
    save({
      handledYear: 2026,
      lastRun: null,
      sent: { year: 2026, users: { 1: '2026-12-01T09:00:00.000Z' } },
    })

    await sendAllInvites(['1', '4'], RELEASED)

    const state = await readRewindEmailsState()

    expect(sendRewindEmails).toHaveBeenCalledWith(settings, ['1', '4'])
    expect(state.sent?.users['1']).not.toBe('2026-12-01T09:00:00.000Z')
    expect(state.lastRun).toMatchObject({ year: 2026, sent: 2 })
  })

  it('sends only to the users the confirmation named', async () => {
    await sendAllInvites(['4', '2'], RELEASED)

    // 1 wasn't named, and 2 isn't on the list
    expect(sendRewindEmails).toHaveBeenCalledWith(settings, ['4'])
  })

  it('refuses once the edition is two months old', async () => {
    expect(await sendAllInvites(['1', '4'], new Date(2027, 1, 2))).toEqual({
      status: 'error',
      error: 'invitesClosed',
    })
  })

  it('refuses while the invites are off', async () => {
    settings.rewind.isReleaseEmailActive = false

    expect(await sendAllInvites(['1', '4'], RELEASED)).toEqual({
      status: 'error',
      error: 'invitesOff',
    })
  })

  it('refuses while another send runs', async () => {
    let finish = () => {}

    vi.mocked(sendRewindEmails).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: 'done', outcomes: [] })
        }),
    )

    const first = sendAllInvites(['1', '4'], RELEASED)

    // Once the first is sending
    await vi.waitFor(() => expect(sendRewindEmails).toHaveBeenCalled())

    expect(await sendAllInvites(['1', '4'], RELEASED)).toEqual({
      status: 'error',
      error: 'invitesSending',
    })

    finish()
    await first
  })
})

describe('sendInvite', () => {
  it('sends again to a user who got it, without a new last run', async () => {
    const lastRun = {
      at: '2026-12-01T09:00:00.000Z',
      year: 2026,
      sent: 2,
      failed: 0,
      skipped: 0,
    }

    save({
      handledYear: 2026,
      lastRun,
      sent: {
        year: 2026,
        users: {
          1: '2026-12-01T09:00:00.000Z',
          4: '2026-12-01T09:00:00.000Z',
        },
      },
    })

    await sendInvite('1', RELEASED)

    const state = await readRewindEmailsState()

    expect(sendRewindEmails).toHaveBeenCalledWith(settings, ['1'])
    expect(state.lastRun).toEqual(lastRun)
    expect(state.sent?.users['1']).not.toBe('2026-12-01T09:00:00.000Z')
    expect(state.sent?.users['4']).toBe('2026-12-01T09:00:00.000Z')
  })

  it("doesn't send to a user who isn't on the list", async () => {
    const report = await sendInvite('2', RELEASED)

    expect(report).toEqual({ status: 'done', outcomes: [] })
    expect(sendRewindEmails).not.toHaveBeenCalled()
  })
})
