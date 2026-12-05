import { Play } from '@/types/playHistory'
import fs from 'fs/promises'
import { isPlainObject } from 'lodash'
import path from 'path'
import { promisify } from 'util'
import zlib from 'zlib'
import { getErrorCode, replaceFile } from './files'

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)
const VERSION = 6
// Their plays miss what came later, such as the percent complete in version 2,
// the episode numbers and streams in 3, Tracearr's artist posters in 4 and its
// item lengths in 5 and album and pause data in 6, so they are read again
const PREVIOUS_VERSIONS = [1, 2, 3, 4, 5]

export type PlaysSnapshot = {
  plays: Play[]
  // -Infinity once the oldest play was read
  readTo: number
  cursor?: string
  toppedUpAt: number
  rebuildAt: number
}

// Fields that came later are missing from older files
const LATER_FIELDS = [
  'percentComplete',
  'seasonNumber',
  'episodeNumber',
  'transcodeDecision',
  'lengthMs',
  'parentRatingKey',
  'albumTitle',
  'albumYear',
  'albumThumb',
  'pausedMs',
] as const

type SavedPlay = Omit<Play, 'avatar' | (typeof LATER_FIELDS)[number]> &
  Partial<Pick<Play, (typeof LATER_FIELDS)[number]>>

type SavedHistory = {
  // The source, its URL and the part of its history, but no API key
  key: string
  plays: SavedPlay[]
  // Each user's avatar once, instead of on every play
  avatars: Record<string, string>
  // Null once the oldest play was read, as JSON has no -Infinity
  readTo: number | null
  cursor?: string
  toppedUpAt: number
  rebuildAt: number
}

type HistoryFile = {
  version: number
  histories: SavedHistory[]
}

export function getHistoryFilePath(): string {
  return path.join(process.cwd(), 'config/play-history.json.gz')
}

function isSavedPlay(play: unknown): play is SavedPlay {
  if (!isPlainObject(play)) {
    return false
  }

  const {
    id,
    startedAt,
    orderedAt,
    identityId,
    percentComplete,
    parentRatingKey,
    albumTitle,
    albumThumb,
    albumYear,
    pausedMs,
  } = play as Partial<SavedPlay>

  return (
    typeof id === 'string' &&
    typeof identityId === 'string' &&
    Number.isFinite(startedAt) &&
    (orderedAt === undefined || Number.isFinite(orderedAt)) &&
    (percentComplete == null || Number.isFinite(percentComplete)) &&
    [parentRatingKey, albumTitle, albumThumb].every(
      (value) => value == null || typeof value === 'string',
    ) &&
    (albumYear == null || Number.isFinite(albumYear)) &&
    (pausedMs == null || (Number.isFinite(pausedMs) && pausedMs >= 0))
  )
}

function isSavedHistory(history: unknown): history is SavedHistory {
  if (!isPlainObject(history)) {
    return false
  }

  const { key, plays, avatars, readTo, cursor, toppedUpAt, rebuildAt } =
    history as Partial<SavedHistory>

  return (
    typeof key === 'string' &&
    Array.isArray(plays) &&
    plays.every(isSavedPlay) &&
    isPlainObject(avatars) &&
    (readTo === null || Number.isFinite(readTo)) &&
    (cursor === undefined || typeof cursor === 'string') &&
    Number.isFinite(toppedUpAt) &&
    Number.isFinite(rebuildAt)
  )
}

function isHistoryFile(file: unknown): file is HistoryFile {
  if (!isPlainObject(file)) {
    return false
  }

  const { version, histories } = file as Partial<HistoryFile>

  return (
    (version === VERSION || PREVIOUS_VERSIONS.includes(Number(version))) &&
    Array.isArray(histories) &&
    histories.every(isSavedHistory)
  )
}

// A history from the previous version answers until it's read again, which
// starts right away.
function toSnapshot(history: SavedHistory, version: number): PlaysSnapshot {
  return {
    plays: history.plays.map((play) => {
      const avatar = history.avatars[play.identityId]

      return {
        ...play,
        ...Object.fromEntries(
          LATER_FIELDS.map((field) => [field, play[field] ?? null]),
        ),
        avatar: typeof avatar === 'string' ? avatar : '',
      } as Play
    }),
    readTo: history.readTo ?? -Infinity,
    cursor: history.cursor,
    toppedUpAt: history.toppedUpAt,
    rebuildAt: version === VERSION ? history.rebuildAt : 0,
  }
}

// The saved histories by their keys. Empty when there are none, or the file
// can't be read.
export async function readHistoryFile(): Promise<Map<string, PlaysSnapshot>> {
  const filePath = getHistoryFilePath()

  let file: unknown

  try {
    file = JSON.parse((await gunzip(await fs.readFile(filePath))).toString())
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      console.warn(
        `[HISTORY] - Unable to read the saved play history from ${filePath}! Reading it again instead.`,
        error,
      )
    }

    return new Map()
  }

  if (!isHistoryFile(file)) {
    console.warn(
      `[HISTORY] - The saved play history in ${filePath} isn't valid! Reading it again instead.`,
    )

    return new Map()
  }

  return new Map(
    file.histories.map((history) => [
      history.key,
      toSnapshot(history, file.version),
    ]),
  )
}

function toSavedHistory(
  key: string,
  { plays, readTo, cursor, toppedUpAt, rebuildAt }: PlaysSnapshot,
): SavedHistory {
  const avatars = new Map<string, string>()
  const savedPlays = plays.map(({ avatar, ...play }) => {
    // Newest first, so a user's newest avatar is the one kept
    if (avatar && !avatars.has(play.identityId)) {
      avatars.set(play.identityId, avatar)
    }

    return play
  })

  return {
    key,
    plays: savedPlays,
    avatars: Object.fromEntries(avatars),
    readTo: readTo === -Infinity ? null : readTo,
    cursor,
    toppedUpAt,
    rebuildAt,
  }
}

// Replaces the file in one step, so a restart halfway through a write still
// finds the previous histories. The plays are copied before the first await,
// so changes made while it writes don't end up half in the file.
export async function writeHistoryFile(
  histories: [key: string, snapshot: PlaysSnapshot][],
): Promise<void> {
  const file: HistoryFile = {
    version: VERSION,
    histories: histories.map(([key, snapshot]) =>
      toSavedHistory(key, snapshot),
    ),
  }

  await replaceFile(getHistoryFilePath(), await gzip(JSON.stringify(file)))
}
