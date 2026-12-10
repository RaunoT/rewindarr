import { Settings } from '@/types/settings'
import { unstable_rethrow } from 'next/navigation'
import getSettings from './getSettings'
import { isGatewayError, isHostDown, markHostDown } from './hostBackoff'
import { normalizeJellyfinId } from './mediaServer'
import { getSnapshot, isObject, saveSnapshot } from './sourceSnapshot'

// Jellyfin itself is only asked with an API key, for what Tracearr doesn't
// know: the names of the libraries and which of them each user can open.

const REQUEST_TIMEOUT = 15 * 1000
const CACHE_TTL = 5 * 60 * 1000

type JellyfinVirtualFolder = {
  ItemId?: string
  Name?: string
}

type JellyfinUser = {
  Id?: string
  Policy?: {
    EnableAllFolders?: boolean
    EnabledFolders?: string[]
  }
}

// The IDs of the libraries a user can open, or `all` for every library,
// including ones added later
export type JellyfinLibraryAccess = string[] | 'all'

// Library names by ID
export type JellyfinLibraryNames = Record<string, string>

type CacheEntry = {
  key: string
  value: unknown
  expiresAt: number
  pending: Promise<unknown> | null
}

// Next.js can bundle this file into more than one chunk, and each copy would
// otherwise ask Jellyfin on its own.
const globalForJellyfin = globalThis as unknown as {
  rewindarrJellyfin?: Map<string, CacheEntry>
}
const cache = (globalForJellyfin.rewindarrJellyfin ??= new Map())

type JellyfinConnection = {
  url: string
  apiKey: string
}

// Only asked while Jellyfin is the media server and has an API key
function getConnection(
  settings: Settings = getSettings(),
): JellyfinConnection | null {
  const { mediaServerType, jellyfinUrl, jellyfinApiKey } = settings.connection

  if (mediaServerType !== 'jellyfin' || !jellyfinUrl || !jellyfinApiKey) {
    return null
  }

  return { url: jellyfinUrl.replace(/\/+$/, ''), apiKey: jellyfinApiKey }
}

export function hasJellyfinApiKey(settings: Settings = getSettings()): boolean {
  return getConnection(settings) !== null
}

export function getJellyfinHeaders(apiKey: string): HeadersInit {
  return {
    Accept: 'application/json',
    Authorization: `MediaBrowser Token="${apiKey}"`,
  }
}

async function fetchJellyfin<T>(
  { url, apiKey }: JellyfinConnection,
  path: string,
): Promise<T | null> {
  if (isHostDown(url)) {
    return null
  }

  let res: Response | undefined

  try {
    // A redirect isn't followed, as the API key would go with it
    res = await fetch(`${url}${path}`, {
      headers: getJellyfinHeaders(apiKey),
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    })

    if (!res.ok) {
      await res.body?.cancel()

      if (isGatewayError(res.status)) {
        markHostDown(url)
      }

      console.error(
        `[JELLYFIN] - API request failed! The path was '${path}'.\n`,
        res.status,
        res.statusText,
      )

      return null
    }

    return await res.json()
  } catch (error) {
    // Next.js marks a route dynamic by throwing from fetch while rendering.
    unstable_rethrow(error)

    if (!res) {
      markHostDown(url)
    }

    console.error(
      `[JELLYFIN] - Error fetching from API! The path was '${path}'.\n`,
      error,
    )

    return null
  }
}

// Caches an answer for a few minutes and shares one in-flight request between
// callers. The last answer is saved, to stand in while Jellyfin is down.
async function getAnswer<T>(
  name: string,
  load: (connection: JellyfinConnection) => Promise<T | null>,
  isValid: (answer: unknown) => answer is T,
): Promise<T | null> {
  const connection = getConnection()

  if (!connection) {
    return null
  }

  // Without the API key, so a new key keeps what was saved with the old one
  const snapshotKey = `jellyfin|${connection.url}|${name}`
  const key = `${snapshotKey}|${connection.apiKey}`
  const entry = cache.get(name)

  if (entry?.key === key) {
    if (entry.value !== null && Date.now() < entry.expiresAt) {
      return entry.value as T
    }

    if (entry.pending) {
      return entry.pending as Promise<T | null>
    }
  }

  const current: CacheEntry = {
    key,
    value: entry?.key === key ? entry.value : null,
    expiresAt: 0,
    pending: null,
  }
  const pending = load(connection).then(async (answer) => {
    current.pending = null

    if (answer === null) {
      return getSnapshot(snapshotKey, isValid)
    }

    current.value = answer
    current.expiresAt = Date.now() + CACHE_TTL
    void saveSnapshot(snapshotKey, answer)

    return answer
  })

  current.pending = pending
  cache.set(name, current)

  return pending
}

function isLibraryNames(answer: unknown): answer is JellyfinLibraryNames {
  return (
    isObject<JellyfinLibraryNames>(answer) &&
    Object.values(answer).every((name) => typeof name === 'string')
  )
}

function isLibraryAccess(answer: unknown): answer is JellyfinLibraryAccess {
  return (
    answer === 'all' ||
    (Array.isArray(answer) && answer.every((id) => typeof id === 'string'))
  )
}

function isAccessByUser(
  answer: unknown,
): answer is Record<string, JellyfinLibraryAccess> {
  return (
    isObject<Record<string, unknown>>(answer) &&
    Object.values(answer).every(isLibraryAccess)
  )
}

export function toLibraryNames(
  folders: JellyfinVirtualFolder[],
): JellyfinLibraryNames {
  return Object.fromEntries(
    folders.flatMap((folder) =>
      folder.ItemId && folder.Name
        ? [[normalizeJellyfinId(folder.ItemId), folder.Name]]
        : [],
    ),
  )
}

export function toAccessByUser(
  users: JellyfinUser[],
): Record<string, JellyfinLibraryAccess> {
  return Object.fromEntries(
    users.flatMap((user) => {
      if (!user.Id) {
        return []
      }

      const policy = user.Policy ?? {}
      const access: JellyfinLibraryAccess = policy.EnableAllFolders
        ? 'all'
        : (policy.EnabledFolders ?? []).map(normalizeJellyfinId)

      return [[normalizeJellyfinId(user.Id), access]]
    }),
  )
}

// Null without an API key, or when Jellyfin couldn't be asked and nothing was
// saved
export async function getJellyfinLibraryNames(): Promise<JellyfinLibraryNames | null> {
  return getAnswer(
    'libraries',
    async (connection) => {
      const folders = await fetchJellyfin<JellyfinVirtualFolder[]>(
        connection,
        '/Library/VirtualFolders',
      )

      return Array.isArray(folders) ? toLibraryNames(folders) : null
    },
    isLibraryNames,
  )
}

// Every user's in one request, as a page or an email often needs several.
// Null as for the names.
async function getAccessByUser(): Promise<Record<
  string,
  JellyfinLibraryAccess
> | null> {
  return getAnswer(
    'access',
    async (connection) => {
      const users = await fetchJellyfin<JellyfinUser[]>(connection, '/Users')

      return Array.isArray(users) ? toAccessByUser(users) : null
    },
    isAccessByUser,
  )
}

// The libraries a Jellyfin user can open. None for a user Jellyfin doesn't
// list, and null as for the names.
export async function getJellyfinLibraryAccess(
  userId: string,
): Promise<JellyfinLibraryAccess | null> {
  const accessByUser = await getAccessByUser()

  if (!accessByUser) {
    return null
  }

  return accessByUser[normalizeJellyfinId(userId)] ?? []
}
