import { Play, PlayMediaType } from '@/types/playHistory'
import { MediaServerType, Settings } from '@/types/settings'
import {
  Activity,
  ActivitySession,
  FirstPlay,
  Library,
  LibraryType,
  SourceUser,
} from '@/types/statsSource'
import {
  TracearrCursorPage,
  TracearrDecision,
  TracearrHistoryRecord,
  TracearrLibrary,
  TracearrMedia,
  TracearrServer,
  TracearrServerOption,
  TracearrServersResponse,
  TracearrStream,
  TracearrStreamsResponse,
  TracearrUser,
  TracearrUserAccount,
} from '@/types/tracearr'
import { maxBy, minBy, pick, sumBy, uniq } from 'lodash'
import { unstable_rethrow } from 'next/navigation'
import qs from 'qs'
import { SavedMediaData, SourceMediaData } from './getMediaAdditionalData'
import getSettings from './getSettings'
import { isGatewayError, isHostDown, markHostDown } from './hostBackoff'
import { LibrariesSize, sumLibrariesSize } from './librariesSize'
import { normalizeJellyfinId } from './mediaServer'
import { isMediaServerType } from './mediaServerName'
import {
  dropStaleHistories,
  getCompleteStoredPlays,
  getStoredPlays,
  HistoryReader,
  PlaysPage,
  readHistories,
} from './playHistory'
import { PLAY_MEDIA_TYPES, toSourceId } from './playStats'
import {
  dropStaleSnapshots,
  getSnapshot,
  isListOf,
  isObject,
  saveSnapshot,
} from './sourceSnapshot'
import {
  claimOwnerBinding,
  clearOwnerBinding,
  getOwnerBindingStamp,
  getSavedOwnerBinding,
  TracearrOwnerBinding,
} from './tracearrOwner'

type QueryParams = {
  [key: string]: string | number | undefined
}

export type TracearrServerUser = {
  identityId: string
  // The media server's own ID for the user, which they sign in with
  userId: string
  username: string
  friendlyName: string
  email: string
  // Null for Jellyfin, which Tracearr doesn't tell admins apart for
  isAdmin: boolean | null
}

// Users saved before Jellyfin have their ID as `plexId`
type SavedServerUser = Omit<TracearrServerUser, 'userId'> & {
  userId?: string
  plexId?: string
}

type CachedValue = {
  value: unknown
  key: string
  expiresAt: number
  pending: Promise<unknown> | null
}

type CachedMedia = {
  media: Promise<TracearrMedia | null>
  // Infinity while the lookup is in flight
  expiresAt: number
}

type RateLimit = {
  limit: number
  remaining: number
  resetsAt: number
}

type TracearrState = {
  cachedValues: Map<string, CachedValue>
  firstPlays: Map<string, { firstPlay: FirstPlay | null; expiresAt: number }>
  firstPlayPending: Map<string, Promise<FirstPlay | null>>
  media: Map<string, CachedMedia>
  rateLimit: RateLimit | null
  nextPacedRequestAt: number
  warnedMissingServerId: string
}

const PAGE_SIZE = 100
const MAX_PAGES = 5000
// Bounds the whole paging run, since each page can take up to the timeout
const PAGINATION_DEADLINE = 20 * 60 * 1000
const MAX_RATE_LIMIT_RETRIES = 3
const REQUEST_TIMEOUT = 30 * 1000
const CACHE_TTL = 5 * 60 * 1000
const ACTIVITY_CACHE_TTL = 3000
const DAY = 24 * 60 * 60 * 1000
// The share of the rate limit that paced requests leave for everything else
const RATE_LIMIT_RESERVE = 0.2
const FIRST_PLAY_CACHE_TTL = DAY
// Plex came out in 2008, so no play is older
const EARLIEST_PLAY = Date.UTC(2008, 0, 1)
// Plex numbers the server owner's local account 1.
const PLEX_OWNER_ACCOUNT_ID = '1'
const LIBRARY_NAMES: Record<LibraryType, string> = {
  movie: 'Movies',
  show: 'Shows',
  artist: 'Music',
}
// What the rollups are read from, which is all a snapshot keeps of them
const ROLLUP_FIELDS = [
  'server_id',
  'server_type',
  'library_id',
  'item_count',
  'movie_count',
  'episode_count',
  'show_count',
  'track_count',
  'total_file_size',
] as const satisfies readonly (keyof TracearrLibrary)[]
// Next.js can bundle this file into more than one chunk, and each copy would
// otherwise read the history and spend the rate limit on its own.
const globalForTracearr = globalThis as unknown as {
  rewindarrTracearr?: TracearrState
}
const state = (globalForTracearr.rewindarrTracearr ??= {
  cachedValues: new Map(),
  firstPlays: new Map(),
  firstPlayPending: new Map(),
  media: new Map(),
  rateLimit: null,
  nextPacedRequestAt: 0,
  warnedMissingServerId: '',
})

// The dev server keeps the state across a hot reload, so it can be older
// than the media cache
state.media ??= new Map()
state.firstPlayPending ??= new Map()

export function getTracearrUrl(settings: Settings = getSettings()): string {
  return settings.connection.tracearrUrl.replace(/\/+$/, '')
}

function getHistoryKey(settings: Settings, serverId: string): string {
  return `tracearr|${getTracearrUrl(settings)}|${serverId}`
}

// Tracearr's history of the media server, and its snapshot. Without the API
// key, so a new key keeps what was read with the old one.
export function getTracearrKey(): string {
  const settings = getSettings()

  return getHistoryKey(settings, settings.connection.tracearrServerId)
}

// The other servers whose plays count, as saved
function getOtherServerIds(settings: Settings = getSettings()): string[] {
  const { tracearrServerId, tracearrOtherServerIds } = settings.connection

  return uniq(tracearrOtherServerIds ?? []).filter(
    (serverId) => serverId && serverId !== tracearrServerId,
  )
}

// Each server's plays are a history of their own, so counting another server
// reads only its plays, and the chosen server's history is kept as it was.
function getHistoryKeys(settings: Settings = getSettings()): string[] {
  return [
    getHistoryKey(settings, settings.connection.tracearrServerId),
    ...getOtherServerIds(settings).map((serverId) =>
      getHistoryKey(settings, serverId),
    ),
  ]
}

function getCacheKey(): string {
  const settings = getSettings()
  const { tracearrApiKey, tracearrServerId } = settings.connection

  return [
    getTracearrUrl(settings),
    tracearrApiKey,
    tracearrServerId,
    ...getOtherServerIds(settings),
  ].join('|')
}

// Caches a successful result for `ttl` and shares one in-flight request
// between concurrent callers.
function cached<T>(
  name: string,
  load: () => Promise<T | null>,
  ttl = CACHE_TTL,
  extraKey?: () => string,
) {
  return async (): Promise<T | null> => {
    const currentKey = () =>
      extraKey ? `${getCacheKey()}|${extraKey()}` : getCacheKey()
    const key = currentKey()

    let entry = state.cachedValues.get(name)

    if (entry && entry.key !== key) {
      entry = undefined
    }

    if (!entry) {
      entry = { value: null, key, expiresAt: 0, pending: null }
      state.cachedValues.set(name, entry)
    }

    if (entry.value && Date.now() < entry.expiresAt) {
      return entry.value as T
    }

    if (!entry.pending) {
      const current = entry
      const pending = load()
        .then((result) => {
          if (
            result &&
            state.cachedValues.get(name) === current &&
            currentKey() === key
          ) {
            current.value = result
            current.expiresAt = Date.now() + ttl
          }

          return result
        })
        .finally(() => {
          if (current.pending === pending) {
            current.pending = null
          }
        })

      current.pending = pending
    }

    return entry.pending as Promise<T | null>
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function updateRateLimit(headers: Headers): void {
  const [limit, remaining, reset] = [
    'x-ratelimit-limit',
    'x-ratelimit-remaining',
    'x-ratelimit-reset',
  ].map((name) => Number(headers.get(name) ?? NaN))

  if ([limit, remaining, reset].every(Number.isFinite) && limit > 0) {
    state.rateLimit = { limit, remaining, resetsAt: Date.now() + reset * 1000 }
  }
}

// Paced requests leave a share of the rate limit for everything else, and
// spread the rest over what's left of the window instead of using it up at
// once. Without rate limit headers, they aren't held back.
async function waitForRateLimit(): Promise<void> {
  const rateLimit = state.rateLimit
  const now = Date.now()

  if (!rateLimit || now >= rateLimit.resetsAt) {
    return
  }

  const spare =
    rateLimit.remaining - Math.ceil(rateLimit.limit * RATE_LIMIT_RESERVE)
  const sendAt =
    spare > 0 ? Math.max(now, state.nextPacedRequestAt) : rateLimit.resetsAt

  // The rest of the spare requests go evenly between this one and the reset
  state.nextPacedRequestAt =
    spare > 0 ? sendAt + (rateLimit.resetsAt - sendAt) / spare : sendAt
  rateLimit.remaining--

  if (sendAt > now) {
    await sleep(sendAt - now)
  }
}

function toAbsoluteUrl(url: string | null, baseUrl: string): string {
  if (!url) {
    return ''
  }

  return url.startsWith('/') ? `${baseUrl}${url}` : url
}

// Plex artwork Tracearr can proxy, which needs the timestamp on the end
const PLEX_THUMB_PATH = /^\/library\/metadata\/\d+\/thumb\/(\d+)$/

// A track's poster is its album's, so the artist's is asked for instead, as
// for Tautulli. Plex ignores the timestamp, but Tracearr only proxies paths
// that have one, so the album's is kept. Jellyfin's are left as they are.
export function getPosterUrl(
  media: Pick<
    TracearrStream,
    'media_type' | 'poster_url' | 'grandparent_rating_key'
  >,
  baseUrl: string,
): string {
  const { media_type, poster_url, grandparent_rating_key } = media
  const [path, query] = poster_url?.split('?') ?? []
  const params = new URLSearchParams(query)
  const timestamp = PLEX_THUMB_PATH.exec(params.get('url') ?? '')?.[1]

  if (
    media_type !== 'track' ||
    !timestamp ||
    !/^\d+$/.test(grandparent_rating_key ?? '')
  ) {
    return toAbsoluteUrl(poster_url, baseUrl)
  }

  params.set(
    'url',
    `/library/metadata/${grandparent_rating_key}/thumb/${timestamp}`,
  )
  // The album's version, which says nothing about the artist's
  params.delete('v')

  return toAbsoluteUrl(`${path}?${params.toString()}`, baseUrl)
}

type FetchOptions = {
  // Waits for its share of the rate limit, for requests that come in long runs
  paced?: boolean
}

export default async function fetchTracearr<T>(
  path: string,
  params?: QueryParams,
  { paced = false }: FetchOptions = {},
): Promise<T | null> {
  const settings = getSettings()
  const tracearrUrl = getTracearrUrl(settings)
  const apiKey = settings.connection.tracearrApiKey

  if (!tracearrUrl) {
    console.error('[TRACEARR] - URL is not configured! Skipping request.')

    return null
  }

  if (!apiKey) {
    console.error('[TRACEARR] - API key is not configured! Skipping request.')

    return null
  }

  const query = qs.stringify(params)
  const url = `${tracearrUrl}/api/v2/public/${path}${query ? `?${query}` : ''}`

  if (isHostDown(tracearrUrl)) {
    return null
  }

  for (let attempt = 0; ; attempt++) {
    if (paced) {
      await waitForRateLimit()
    }

    let res: Response | undefined

    try {
      res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        cache: 'no-store',
        // A signal also opts out of Next.js memoizing identical requests
        // within a render, which would replay the 429 to every retry.
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      })

      updateRateLimit(res.headers)

      // Every v2 route shares one per-key budget, which a long history read
      // can use up.
      if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfter = Number(res.headers.get('Retry-After')) || 5

        await res.body?.cancel()
        console.warn(
          `[TRACEARR] - Rate limited! Retrying '${path}' in ${retryAfter}s.`,
        )
        await sleep(Math.min(retryAfter, 60) * 1000)

        continue
      }

      if (!res.ok) {
        await res.body?.cancel()

        if (isGatewayError(res.status)) {
          markHostDown(tracearrUrl)
        }

        console.error(
          `[TRACEARR] - API request failed! The path was '${path}'.\n`,
          res.status,
          res.statusText,
        )

        return null
      }

      return await res.json()
    } catch (error) {
      // Next.js marks a route dynamic by throwing from fetch while rendering.
      unstable_rethrow(error)

      // Without an answer at all, it's the host that's down
      if (!res) {
        markHostDown(tracearrUrl)
      }

      console.error(
        `[TRACEARR] - Error fetching from API! The path was '${path}'.\n`,
        error,
      )

      return null
    }
  }
}

type PagesResult<T> = {
  items: T[]
  // False when paging stopped early, so there are pages that weren't read
  isComplete: boolean
}

async function fetchPages<T>(
  path: string,
  params?: QueryParams,
): Promise<PagesResult<T> | null> {
  const items: T[] = []
  const seenCursors = new Set<string>()
  const deadline = Date.now() + PAGINATION_DEADLINE

  let cursor: string | undefined

  for (let pageCount = 0; pageCount < MAX_PAGES; pageCount++) {
    if (Date.now() > deadline) {
      console.error(
        `[TRACEARR] - Reading '${path}' took longer than ${PAGINATION_DEADLINE / 60000} minutes! Giving up after ${items.length} items.`,
      )

      return null
    }

    const page = await fetchTracearr<TracearrCursorPage<T>>(path, {
      ...params,
      pageSize: PAGE_SIZE,
      cursor,
    })

    if (!page) {
      return null
    }

    if (!Array.isArray(page.data)) {
      console.error(`[TRACEARR] - Unexpected response for '${path}'!`)

      return null
    }

    items.push(...page.data)
    cursor = page.meta?.nextCursor ?? undefined

    if (!cursor) {
      return { items, isComplete: true }
    }

    if (seenCursors.has(cursor)) {
      console.warn(
        `[TRACEARR] - '${path}' repeated a pagination cursor! Stopping at ${items.length} items.`,
      )

      return { items, isComplete: false }
    }

    seenCursors.add(cursor)
  }

  console.warn(
    `[TRACEARR] - '${path}' has more than ${MAX_PAGES} pages! Stopping at ${items.length} items.`,
  )

  return { items, isComplete: false }
}

const getServers = cached<TracearrServer[]>('servers', async () => {
  const res = await fetchTracearr<TracearrServersResponse>('servers')

  return Array.isArray(res?.data) ? res.data : null
})

// Rewind is built around one media server, its users and its links, so every
// other server Tracearr tracks only counts for its plays, when it's chosen for
// that. Emby isn't supported. Without a saved choice, the only server is used,
// of the type when one is given.
export function selectServer(
  servers: TracearrServer[],
  serverId: string,
  type?: MediaServerType,
): TracearrServer | undefined {
  const supported = servers.filter(
    (server) =>
      isMediaServerType(server.server_type) &&
      (!type || server.server_type === type),
  )

  if (serverId) {
    return supported.find((server) => server.server_id === serverId)
  }

  return supported.length === 1 ? supported[0] : undefined
}

// The other servers whose plays count with the chosen one's, of either type,
// as Tracearr lists them
export function selectOtherServers(
  servers: TracearrServer[],
  server: TracearrServer,
  serverIds: string[],
): TracearrServer[] {
  return servers.filter(
    ({ server_id, server_type }) =>
      isMediaServerType(server_type) &&
      server_id !== server.server_id &&
      serverIds.includes(server_id),
  )
}

export function toServerOptions(
  servers: TracearrServer[],
): TracearrServerOption[] {
  return servers
    .filter((server) => isMediaServerType(server.server_type))
    .map(({ server_id, server_name, server_type }) => ({
      server_id,
      server_name,
      server_type: server_type as MediaServerType,
    }))
}

export async function getTracearrServers(): Promise<TracearrServerOption[]> {
  return toServerOptions((await getServers()) ?? [])
}

async function getSelectedServer(): Promise<TracearrServer | null> {
  const servers = await getServers()

  if (!servers) {
    return null
  }

  const { tracearrServerId, mediaServerType } = getSettings().connection

  let server = selectServer(servers, tracearrServerId)

  if (!server) {
    // Settings saved before the choice was kept have no ID, and only ever
    // used a Plex server
    server = selectServer(servers, '', mediaServerType)

    if (
      server &&
      tracearrServerId &&
      state.warnedMissingServerId !== tracearrServerId
    ) {
      state.warnedMissingServerId = tracearrServerId
      console.warn(
        `[TRACEARR] - The saved server '${tracearrServerId}' no longer exists! Using '${server.server_name}' instead.`,
      )
    }
  }

  if (!server) {
    console.error(
      '[TRACEARR] - No server selected! Choose one in the connection settings.',
    )

    return null
  }

  return server
}

async function getServerId(): Promise<string | null> {
  return (await getSelectedServer())?.server_id ?? null
}

// The servers whose plays count, the chosen one first. A saved server that's
// gone from Tracearr is left out.
async function getCountedServerIds(): Promise<string[] | null> {
  const [servers, server] = await Promise.all([
    getServers(),
    getSelectedServer(),
  ])

  if (!servers || !server) {
    return null
  }

  return [
    server.server_id,
    ...selectOtherServers(servers, server, getOtherServerIds()).map(
      ({ server_id }) => server_id,
    ),
  ]
}

// An account on any server, by the names a stream on that server can carry
type ServerAccount = {
  serverId: string
  identityId: string
  names: string[]
}

export type ClaimableTracearrOwner = {
  historyKey: string
  serverId: string
  identityId: string
  // Actual binding currently stored for `historyKey` (used for strict CAS),
  // even when it did not resolve this owner row.
  storedBinding?: TracearrOwnerBinding
  // True only when this owner row was actively resolved into `users` using
  // `storedBinding`.
  resolvedFromSavedBinding: boolean
}

export type ClaimableOwnerLookup =
  | { status: 'found'; owner: ClaimableTracearrOwner }
  | { status: 'none' }
  | { status: 'unavailable' }

type ServerUsers = {
  users: TracearrServerUser[]
  // Selected-server Plex owners without a native Tracearr plex_account_id
  // (either unlinked or resolved only through a saved verified binding).
  claimableOwners: ClaimableTracearrOwner[]
  // Native Plex IDs on the selected server (excluding saved bindings).
  knownPlexIds: Set<string>
  // Every server's, so a stream on another server is matched among that
  // server's own people
  accounts: ServerAccount[]
  // False when paging stopped early, so a user may be on an unread page
  isComplete: boolean
}

// The owner's local Plex account ID isn't their plex.tv ID, which Tracearr only
// knows from the Plex account they signed in with.
function getPlexUserId(
  user: TracearrUser,
  accounts: TracearrUserAccount[],
  ownerAccount?: TracearrUserAccount,
): string | undefined {
  return (
    ownerAccount?.plex_account_id ||
    accounts.find((account) => account.plex_account_id)?.plex_account_id ||
    user.plex_account_id ||
    accounts.find(
      (account) => account.external_user_id !== PLEX_OWNER_ACCOUNT_ID,
    )?.external_user_id
  )
}

function getActiveServerAccounts(
  user: TracearrUser,
  serverId: string,
): TracearrUserAccount[] {
  return (user.accounts ?? []).filter(
    (account) => account.server_id === serverId && !account.removed_at,
  )
}

async function loadServerUsers(): Promise<ServerUsers | null> {
  const settings = getSettings()
  const [pages, server] = await Promise.all([
    fetchPages<TracearrUser>('users'),
    getSelectedServer(),
  ])

  if (!pages || !server) {
    return null
  }

  const historyKey = getHistoryKey(settings, server.server_id)
  const isPlex = server.server_type === 'plex'
  const knownPlexIds = new Set<string>()

  if (isPlex) {
    for (const user of pages.items) {
      const accounts = getActiveServerAccounts(user, server.server_id)

      if (!accounts.length) {
        continue
      }

      const ownerAccount = accounts.find(
        (account) => account.external_user_id === PLEX_OWNER_ACCOUNT_ID,
      )
      const plexId = getPlexUserId(user, accounts, ownerAccount)

      if (plexId) {
        knownPlexIds.add(plexId)
      }
    }
  }

  const savedOwner = isPlex ? getSavedOwnerBinding(historyKey) : undefined
  const claimableOwners: ClaimableTracearrOwner[] = []
  const users = pages.items.flatMap((user) => {
    const accounts = getActiveServerAccounts(user, server.server_id)

    if (!accounts.length) {
      return []
    }

    const ownerAccount = isPlex
      ? accounts.find(
          (account) => account.external_user_id === PLEX_OWNER_ACCOUNT_ID,
        )
      : undefined
    const plexId = isPlex
      ? getPlexUserId(user, accounts, ownerAccount)
      : undefined

    let boundPlexId: string | undefined

    if (isPlex && ownerAccount && !plexId) {
      const hasMatchingBinding =
        pages.isComplete &&
        savedOwner?.identityId === user.id &&
        !knownPlexIds.has(savedOwner.plexId)

      if (hasMatchingBinding) {
        boundPlexId = savedOwner.plexId
      }

      claimableOwners.push({
        historyKey,
        serverId: server.server_id,
        identityId: user.id,
        ...(savedOwner && { storedBinding: savedOwner }),
        resolvedFromSavedBinding: hasMatchingBinding,
      })
    }

    const userId = isPlex
      ? (plexId ?? boundPlexId)
      : normalizeJellyfinId(accounts[0].external_user_id)

    if (!userId) {
      return []
    }

    return [
      {
        identityId: user.id,
        userId,
        username: (ownerAccount ?? accounts[0]).username,
        friendlyName: user.identity_name || user.username,
        email: user.email || '',
        isAdmin: isPlex ? !!ownerAccount : null,
      },
    ]
  })
  const accounts = pages.items.flatMap((user) =>
    (user.accounts ?? [])
      .filter((account) => !account.removed_at)
      .map((account) => ({
        serverId: account.server_id,
        identityId: user.id,
        names: [user.identity_name || user.username, account.username],
      })),
  )

  return {
    users,
    claimableOwners,
    knownPlexIds,
    accounts,
    isComplete: pages.isComplete,
  }
}

const getServerUsers = cached<ServerUsers>(
  'users',
  loadServerUsers,
  CACHE_TTL,
  getOwnerBindingStamp,
)

// A list that stopped early is still good for the stats, which count who it
// has. While Tracearr is down, the saved list stands in, without the emails.
export async function getTracearrServerUsers(): Promise<TracearrServerUser[]> {
  const key = `${getTracearrKey()}|users`
  const list = await getServerUsers()

  if (!list) {
    const saved = await getSnapshot(key, isListOf<SavedServerUser>)

    return (saved ?? []).map(({ plexId, ...user }) => ({
      ...user,
      userId: user.userId ?? plexId ?? '',
    }))
  }

  if (list.isComplete) {
    void saveSnapshot(
      key,
      list.users.map((user) => ({ ...user, email: '' })),
    )
  }

  return list.users
}

export type TracearrUserLookup = TracearrServerUser & {
  fromSavedBinding?: true
}

// Null when Tracearr couldn't be asked, or when the list stopped early and the
// user isn't in it. Undefined when the whole list doesn't have the user.
export async function getTracearrUser(
  userId: string,
): Promise<TracearrUserLookup | null | undefined> {
  const list = await getServerUsers()

  if (!list) {
    return null
  }

  const user = list.users.find((user) => user.userId === userId)

  if (!user) {
    return list.isComplete ? undefined : null
  }

  const fromSavedBinding = list.claimableOwners.some(
    (owner) =>
      owner.resolvedFromSavedBinding &&
      owner.identityId === user.identityId &&
      owner.storedBinding?.plexId === user.userId,
  )

  return fromSavedBinding ? { ...user, fromSavedBinding: true } : user
}

// Finds the single Plex owner on the selected server without a native
// plex_account_id so login can claim or revalidate them against live Plex.
export async function getClaimableTracearrOwner(
  plexId: string,
  options?: { fresh?: boolean },
): Promise<ClaimableOwnerLookup> {
  const list = options?.fresh ? await loadServerUsers() : await getServerUsers()

  if (!list || !list.isComplete) {
    return { status: 'unavailable' }
  }

  if (list.claimableOwners.length !== 1 || list.knownPlexIds.has(plexId)) {
    return { status: 'none' }
  }

  return { status: 'found', owner: list.claimableOwners[0] }
}

export async function claimTracearrOwner(
  historyKey: string,
  identityId: string,
  plexId: string,
  options?: {
    expectedPrevious?: TracearrOwnerBinding
    canCommit?: () => boolean
  },
): Promise<boolean> {
  const claimed = await claimOwnerBinding(
    historyKey,
    {
      identityId,
      plexId,
    },
    options,
  )

  if (!claimed) {
    return false
  }

  state.cachedValues.delete('users')

  const committed = getSavedOwnerBinding(historyKey)

  return committed?.identityId === identityId && committed?.plexId === plexId
}

export async function clearTracearrOwner(
  historyKey: string,
  expected: TracearrOwnerBinding,
  options?: {
    canCommit?: () => boolean
  },
): Promise<boolean> {
  const cleared = await clearOwnerBinding(historyKey, expected, options)

  if (cleared) {
    state.cachedValues.delete('users')
  }

  return cleared
}

// `/users` has no avatars, so they come from the plays already in memory.
function getCachedAvatars(): Map<string, string> {
  const avatars = new Map<string, string>()

  for (const play of getStoredPlays(getHistoryKeys())) {
    if (play.avatar && !avatars.has(play.identityId)) {
      avatars.set(play.identityId, play.avatar)
    }
  }

  return avatars
}

export async function getTracearrUsers(): Promise<SourceUser[]> {
  const users = await getTracearrServerUsers()
  const avatars = getCachedAvatars()

  return users.map((user) => {
    const avatar = avatars.get(user.identityId) ?? ''
    // `thumb` goes straight into next/image, which only allows plex.tv
    // avatars, so Tracearr's proxied ones go through the image route.
    const thumb =
      !avatar || avatar.startsWith('https://plex.tv/')
        ? avatar
        : `/api/image?url=${encodeURIComponent(avatar)}`

    return {
      is_admin: user.isAdmin ? 1 : 0,
      is_restricted: 0,
      is_active: 1,
      user_id: user.userId,
      friendly_name: user.friendlyName,
      thumb,
      user_thumb: avatar,
      username: user.username,
      email: user.email,
      shared_libraries: [],
    }
  })
}

function toPlay(record: TracearrHistoryRecord, baseUrl: string): Play | null {
  const mediaType = record.media_type as PlayMediaType
  const startedAt = getStartedAt(record)

  if (
    !PLAY_MEDIA_TYPES.includes(mediaType) ||
    !Number.isFinite(startedAt) ||
    startedAt <= 0
  ) {
    return null
  }

  const durationMs =
    typeof record.duration_ms === 'number' &&
    Number.isFinite(record.duration_ms) &&
    record.duration_ms >= 0
      ? record.duration_ms
      : 0
  const lengthMs =
    typeof record.total_duration_ms === 'number' &&
    Number.isFinite(record.total_duration_ms) &&
    record.total_duration_ms > 0
      ? record.total_duration_ms
      : null
  const percentComplete =
    typeof record.percent_complete === 'number' &&
    Number.isFinite(record.percent_complete)
      ? record.percent_complete
      : null

  return {
    id: record.id,
    startedAt,
    mediaType,
    durationMs,
    lengthMs,
    percentComplete,
    title: record.media_title,
    showTitle: record.show_title,
    artistName: record.artist_name,
    year: record.year,
    thumb: getPosterUrl(record, baseUrl),
    ratingKey: record.rating_key,
    grandparentRatingKey: record.grandparent_rating_key,
    mediaId: record.media_id,
    showMediaId: record.show_media_id,
    imdbId: record.imdb_id,
    tmdbId: record.tmdb_id,
    identityId: record.user.id,
    avatar: toAbsoluteUrl(record.user.avatar_url, baseUrl),
    seasonNumber: record.media_type === 'episode' ? record.season_number : null,
    episodeNumber:
      record.media_type === 'episode' ? record.episode_number : null,
    transcodeDecision: getTranscodeDecision(record),
  }
}

// A page of a server's history, newest first. Without a window, Tracearr
// returns every segment of a play, not only the ones inside the window.
async function fetchPlaysPage(
  serverId: string,
  cursor?: string,
): Promise<PlaysPage | null> {
  const page = await fetchTracearr<TracearrCursorPage<TracearrHistoryRecord>>(
    'history',
    { server_id: serverId, pageSize: PAGE_SIZE, cursor },
    { paced: true },
  )

  if (!page) {
    return null
  }

  if (!Array.isArray(page.data)) {
    console.error(`[TRACEARR] - Unexpected response for 'history'!`)

    return null
  }

  const baseUrl = getTracearrUrl()

  return {
    plays: page.data.flatMap((record) => {
      const play =
        record.server_id === serverId ? toPlay(record, baseUrl) : null

      return play ? [play] : []
    }),
    oldest: Math.min(
      ...page.data
        .map(getStartedAt)
        .filter((time) => Number.isFinite(time) && time > 0),
    ),
    cursor: page.meta?.nextCursor ?? undefined,
  }
}

function createHistoryReader(
  key: string,
  getId: () => Promise<string | null>,
): HistoryReader {
  return {
    key,
    readPage: async (cursor) => {
      const serverId = await getId()

      return serverId ? fetchPlaysPage(serverId, cursor) : null
    },
    getFirstPlayAt: async () => {
      const serverId = await getId()

      return serverId ? getServerFirstPlayAt(serverId) : null
    },
  }
}

// Tracearr's history of each server whose plays count, the chosen one's first,
// read into the shared play store. Each server's plays keep its own rating
// keys, so the chosen server can change without reading them again. A server
// that's gone from Tracearr has no plays to read.
export function getTracearrHistoryReaders(): HistoryReader[] {
  const settings = getSettings()
  const keys = getHistoryKeys(settings)
  const snapshotPrefix = settings.connection.tracearrServerId
    ? `${getHistoryKey(settings, settings.connection.tracearrServerId)}|`
    : `tracearr|${getTracearrUrl(settings)}|`

  void dropStaleHistories(keys)
  void dropStaleSnapshots(snapshotPrefix)

  return [
    createHistoryReader(keys[0], getServerId),
    ...getOtherServerIds(settings).map((serverId, i) =>
      createHistoryReader(keys[i + 1], async () => serverId),
    ),
  ]
}

// Rating keys are each server's own, so only the chosen server's open an item.
// The others' are found from the item instead.
function withoutRatingKeys(play: Play): Play {
  return { ...play, ratingKey: null, grandparentRatingKey: null }
}

export async function getTracearrPlays(since: string | Date): Promise<Play[]> {
  const sinceTime = new Date(since).getTime()

  if (!Number.isFinite(sinceTime)) {
    console.error(`[TRACEARR] - Invalid history start date '${since}'!`)

    return []
  }

  const otherServerIds = getOtherServerIds()
  const [[plays, ...otherPlays], countedServerIds] = await Promise.all([
    readHistories(getTracearrHistoryReaders(), sinceTime),
    otherServerIds.length ? getCountedServerIds() : null,
  ])

  // A server that's gone from Tracearr, or is now the chosen one, no longer
  // counts. While Tracearr is down, the saved choice stands.
  return [
    ...plays,
    ...otherPlays
      .filter(
        (_, i) =>
          !countedServerIds ||
          countedServerIds.slice(1).includes(otherServerIds[i]),
      )
      .flat()
      .map(withoutRatingKeys),
  ]
}

function getStartedAt(record: TracearrHistoryRecord): number {
  return record.started_at ? new Date(record.started_at).getTime() : Number.NaN
}

type PlaysUntil = {
  oldest?: TracearrHistoryRecord
  // True when the page holds every play up to its cutoff
  isComplete: boolean
}

// The newest page of plays up to `until`. Undefined when Tracearr couldn't be
// asked, or returned a play after `until`, which would keep a search from ever
// ending.
async function fetchPlaysUntil(
  params: QueryParams,
  until?: number,
): Promise<PlaysUntil | undefined> {
  const page = await fetchTracearr<TracearrCursorPage<TracearrHistoryRecord>>(
    'history',
    {
      ...params,
      until: until === undefined ? undefined : new Date(until).toISOString(),
      pageSize: PAGE_SIZE,
    },
  )

  if (
    !Array.isArray(page?.data) ||
    (until !== undefined &&
      !page.data.every((record) => getStartedAt(record) <= until))
  ) {
    return undefined
  }

  return {
    oldest: minBy(page.data, getStartedAt),
    isComplete: page.data.length < PAGE_SIZE && !page.meta?.nextCursor,
  }
}

// History only pages back from the newest play. Each page's oldest play is the
// earliest known so far, and the next cutoff is halfway between it and the last
// time known to have none. A page that holds every play up to its cutoff ends
// the search, so users with few plays take one request.
async function findFirstPlay(
  params: QueryParams,
  noPlaysBefore: number,
): Promise<TracearrHistoryRecord | null | undefined> {
  const newest = await fetchPlaysUntil(params)

  if (!newest) {
    return undefined
  }

  if (!newest.oldest) {
    return null
  }

  let firstPlay = newest.oldest
  let isComplete = newest.isComplete
  let noPlaysUntil = noPlaysBefore - 1

  while (!isComplete && getStartedAt(firstPlay) - noPlaysUntil > 1) {
    const middle = Math.floor((noPlaysUntil + getStartedAt(firstPlay)) / 2)
    const page = await fetchPlaysUntil(params, middle)

    if (!page) {
      return undefined
    }

    if (page.oldest) {
      firstPlay = page.oldest
      isComplete = page.isComplete
    } else {
      noPlaysUntil = middle
    }
  }

  return firstPlay
}

// No user's first play on a server is older than the server's, so it bounds
// every search
function getServerFirstPlayAt(serverId: string): Promise<number | null> {
  return cached<number>(
    `serverFirstPlayAt|${serverId}`,
    async () => {
      const firstPlay = await findFirstPlay(
        { server_id: serverId },
        EARLIEST_PLAY,
      )
      const firstPlayAt = firstPlay ? getStartedAt(firstPlay) : NaN

      return Number.isFinite(firstPlayAt) ? firstPlayAt : null
    },
    FIRST_PLAY_CACHE_TTL,
  )()
}

// The user's first play on any server whose plays count. Each server is
// searched on its own, as without one Tracearr searches every server.
async function findUserFirstPlay(
  identityId: string,
  serverIds: string[],
): Promise<TracearrHistoryRecord | null | undefined> {
  const records = await Promise.all(
    serverIds.map(async (serverId) =>
      findFirstPlay(
        { user_id: identityId, server_id: serverId },
        (await getServerFirstPlayAt(serverId)) ?? EARLIEST_PLAY,
      ),
    ),
  )

  if (records.includes(undefined)) {
    return undefined
  }

  return (
    minBy(
      records.filter((record): record is TracearrHistoryRecord => !!record),
      getStartedAt,
    ) ?? null
  )
}

export async function getTracearrFirstPlay(
  userId: string,
): Promise<FirstPlay | null> {
  const [user, serverIds] = await Promise.all([
    getTracearrUser(userId),
    getCountedServerIds(),
  ])

  if (!user || !serverIds) {
    return null
  }

  const key = `${getCacheKey()}|${user.identityId}`
  const now = Date.now()
  const cache = state.firstPlays.get(key)

  if (cache?.firstPlay && now < cache.expiresAt) {
    return cache.firstPlay
  }

  // When every counted server's play history is already complete in memory,
  // find the user's earliest play without paging Tracearr over HTTP.
  const settings = getSettings()
  const chosenKey = getHistoryKey(
    settings,
    settings.connection.tracearrServerId,
  )
  const otherIds = getOtherServerIds(settings).filter((id) =>
    serverIds.slice(1).includes(id),
  )
  const historyKeys = [
    chosenKey,
    ...otherIds.map((id) => getHistoryKey(settings, id)),
  ]

  if (historyKeys.length === serverIds.length) {
    const stored = getCompleteStoredPlays(historyKeys)

    if (stored) {
      let earliest: { play: Play; isChosenServer: boolean } | null = null

      for (let i = 0; i < stored.length; i++) {
        for (const play of stored[i]) {
          if (
            play.identityId === user.identityId &&
            (!earliest || play.startedAt < earliest.play.startedAt)
          ) {
            earliest = { play, isChosenServer: i === 0 }
          }
        }
      }

      if (!earliest) {
        state.firstPlays.set(key, {
          firstPlay: null,
          expiresAt: now + CACHE_TTL,
        })

        return null
      }

      const firstPlay: FirstPlay = {
        date: new Date(earliest.play.startedAt).toISOString(),
        title:
          earliest.play.showTitle ||
          earliest.play.artistName ||
          earliest.play.title,
        play: earliest.isChosenServer
          ? earliest.play
          : withoutRatingKeys(earliest.play),
      }

      state.firstPlays.set(key, {
        firstPlay,
        expiresAt: now + FIRST_PLAY_CACHE_TTL,
      })

      return firstPlay
    }
  }

  if (cache && now < cache.expiresAt) {
    return cache.firstPlay
  }

  const pending = state.firstPlayPending.get(key)

  if (pending) {
    return pending
  }

  const load = (async (): Promise<FirstPlay | null> => {
    const currentNow = Date.now()

    for (const [cacheKey, { expiresAt }] of state.firstPlays) {
      if (currentNow >= expiresAt) {
        state.firstPlays.delete(cacheKey)
      }
    }

    const record = await findUserFirstPlay(user.identityId, serverIds)

    if (record === undefined) {
      return cache?.firstPlay ?? null
    }

    const play = record && toPlay(record, getTracearrUrl())
    const firstPlay =
      record && Number.isFinite(getStartedAt(record))
        ? {
            date: new Date(record.started_at).toISOString(),
            title:
              record.show_title || record.artist_name || record.media_title,
            play:
              play && record.server_id !== serverIds[0]
                ? withoutRatingKeys(play)
                : (play ?? null),
          }
        : null

    // The first play only changes once a user without plays starts watching
    state.firstPlays.set(key, {
      firstPlay,
      expiresAt: currentNow + (firstPlay ? FIRST_PLAY_CACHE_TTL : CACHE_TTL),
    })

    return firstPlay
  })().finally(() => {
    if (state.firstPlayPending.get(key) === load) {
      state.firstPlayPending.delete(key)
    }
  })

  state.firstPlayPending.set(key, load)

  return load
}

const getAllLibraries = cached<TracearrLibrary[]>('libraries', async () => {
  const res = await fetchTracearr<{ data: TracearrLibrary[] }>('libraries')

  return Array.isArray(res?.data) ? res.data : null
})

// The saved rollups stand in while Tracearr is down
async function getLibraryRollups(): Promise<TracearrLibrary[] | null> {
  const key = `${getTracearrKey()}|libraries`
  const [libraries, serverId] = await Promise.all([
    getAllLibraries(),
    getServerId(),
  ])

  if (!libraries || !serverId) {
    return getSnapshot(key, isListOf<TracearrLibrary>)
  }

  const rollups = libraries
    .filter((library) => library.server_id === serverId)
    .map((library) => pick(library, ROLLUP_FIELDS))

  void saveSnapshot(key, rollups)

  return rollups
}

// Built from the same two lists as the libraries, so whether Tracearr counts as
// reachable never disagrees with the libraries shown. A missing server
// choice is a setup problem, not an outage. Costs no extra call.
export async function isTracearrReachable(): Promise<boolean> {
  const url = getTracearrUrl()

  if (url && isHostDown(url)) {
    return false
  }

  const [libraries, servers] = await Promise.all([
    getAllLibraries(),
    getServers(),
  ])

  return libraries !== null && servers !== null
}

function getLibraryType(library: TracearrLibrary): LibraryType | null {
  if (library.track_count) {
    return 'artist'
  }

  if (library.show_count || library.episode_count) {
    return 'show'
  }

  if (library.movie_count) {
    return 'movie'
  }

  return null
}

// Tracearr doesn't expose library names, so each media type becomes one
// library that spans every library of that type on the server.
export async function getTracearrLibraries(): Promise<Library[]> {
  const rollups = (await getLibraryRollups()) ?? []
  const allTypes = Object.keys(LIBRARY_NAMES) as LibraryType[]
  const rollupTypes = rollups.map(getLibraryType)
  // Tracearr reports no libraries until it has synced them.
  const types = rollups.length
    ? allTypes.filter((type) => rollupTypes.includes(type))
    : allTypes

  return types.map((type) => {
    const libraries = rollups.filter(
      (library) => getLibraryType(library) === type,
    )
    const countByType = {
      movie: sumBy(libraries, 'movie_count'),
      show: sumBy(libraries, 'show_count'),
      artist: sumBy(
        libraries,
        (library) => library.item_count - library.track_count,
      ),
    }
    const childCountByType = {
      movie: 0,
      show: sumBy(libraries, 'episode_count'),
      artist: sumBy(libraries, 'track_count'),
    }

    return {
      section_id: type,
      section_name: LIBRARY_NAMES[type],
      section_type: type,
      count: String(countByType[type]),
      parent_count: '0',
      child_count: String(childCountByType[type]),
      is_active: 1,
    }
  })
}

export async function getTracearrLibrariesSize(
  libraries: Library[],
): Promise<LibrariesSize> {
  const rollups = (await getLibraryRollups()) ?? []
  const types = libraries.map((library) => library.section_type)

  return sumLibrariesSize(
    rollups
      .filter((library) => {
        const type = getLibraryType(library)

        return type && types.includes(type)
      })
      .map((library) => ({
        size: library.total_file_size,
        hasItems: library.item_count > 0,
      })),
  )
}

// One Rewind looks a show up for its actors, its genres and the taste match,
// and Rewinds opened close together look up many of the same shows. So every
// caller shares one lookup per item for a few minutes, like the other answers,
// the ones asking while it's in flight too. A failed lookup isn't kept, so the
// next caller asks again. The answer covers every server, and each caller picks
// out the rows of the server in use then.
function fetchMedia(mediaId: string): Promise<TracearrMedia | null> {
  const key = `${getCacheKey()}|${mediaId}`
  const now = Date.now()
  const cached = state.media.get(key)

  if (cached && now < cached.expiresAt) {
    return cached.media
  }

  for (const [cacheKey, { expiresAt }] of state.media) {
    if (now >= expiresAt) {
      state.media.delete(cacheKey)
    }
  }

  const entry: CachedMedia = {
    media: fetchTracearr<TracearrMedia>(`media/${mediaId}`),
    expiresAt: Infinity,
  }
  const forget = () => {
    if (state.media.get(key) === entry) {
      state.media.delete(key)
    }
  }

  state.media.set(key, entry)
  entry.media.then((media) => {
    if (media) {
      entry.expiresAt = Date.now() + CACHE_TTL
    } else {
      forget()
    }
  }, forget)

  return entry.media
}

// The newest of the items still on the chosen server is the one to open, so a
// title played only on another server opens there too
function getChosenServerRatingKey(
  media: TracearrMedia | null,
  serverId: string,
): string | null {
  const items = Array.isArray(media?.availability) ? media.availability : []

  return (
    maxBy(
      items.filter(
        (item) =>
          item.server_id === serverId && !item.removed_at && item.rating_key,
      ),
      (item) => Date.parse(item.added_at ?? '') || 0,
    )?.rating_key ?? null
  )
}

// Whether the item was removed from every server whose plays count, and its
// IDs. The saved IDs and year stand in while Tracearr is down, so a show isn't
// looked up by its title alone. Items removed before Tracearr first synced the
// libraries have no availability for the servers at all, which only counts
// once the chosen one has synced.
export async function getTracearrMedia(
  mediaId?: string | null,
): Promise<Omit<SourceMediaData, 'thumb'>> {
  if (!mediaId) {
    return { isDeleted: false }
  }

  const key = `${getTracearrKey()}|media|${mediaId}`
  const [media, serverIds] = await Promise.all([
    fetchMedia(mediaId),
    getCountedServerIds(),
  ])

  if (!media) {
    const saved = await getSnapshot(key, isObject<SavedMediaData>)

    return { isDeleted: false, ids: saved?.ids, year: saved?.year }
  }

  const availability = Array.isArray(media.availability)
    ? media.availability.filter((item) => serverIds?.includes(item.server_id))
    : []
  const mediaData: SavedMediaData = {
    ids: {
      imdb: media.imdb_id || null,
      tmdb: media.tmdb_id || null,
      tvdb: media.tvdb_id || null,
    },
    year: media.year || null,
  }
  const ratingKey = serverIds && getChosenServerRatingKey(media, serverIds[0])

  void saveSnapshot(key, mediaData)

  return {
    isDeleted: availability.length
      ? availability.every((item) => item.removed_at)
      : Array.isArray(media.availability) &&
        !!serverIds &&
        !!(await getLibraryRollups())?.length,
    ...mediaData,
    ...(ratingKey && { ratingKey: toSourceId(ratingKey) }),
  }
}

const DECISIONS = {
  directplay: 'direct play',
  copy: 'copy',
  transcode: 'transcode',
}

// The whole stream's decision in Plex's words, as Tautulli gives it. Null when
// Tracearr has none.
export function getTranscodeDecision(stream: {
  is_transcode?: boolean | null
  video_decision?: TracearrDecision | null
  audio_decision?: TracearrDecision | null
}): string | null {
  const decisions = [stream.video_decision, stream.audio_decision]

  // A track's own decision counts when the stream's is missing
  if (stream.is_transcode || decisions.includes('transcode')) {
    return 'transcode'
  }

  if (decisions.includes('copy')) {
    return 'copy'
  }

  return stream.is_transcode === false || decisions.some(Boolean)
    ? 'direct play'
    : null
}

const CHANNEL_LAYOUTS: Record<number, string> = {
  1: 'Mono',
  2: 'Stereo',
  6: '5.1',
  8: '7.1',
}

// In Plex's form, as Tautulli sends them
function toGuids({ imdb_id, tmdb_id, tvdb_id }: TracearrStream): string[] {
  return [
    imdb_id && `imdb://${imdb_id}`,
    tmdb_id && `tmdb://${tmdb_id}`,
    tvdb_id && `tvdb://${tvdb_id}`,
  ].filter((guid): guid is string => !!guid)
}

// Streams only carry a display name, which two users can share, so only a
// name one user has counts. On another server, the name is looked for among
// that server's own people, as someone there can share a name with a user of
// the chosen server, and their stream would then show as that user's.
function findStreamUser(
  stream: TracearrStream,
  users: TracearrServerUser[],
  accounts: ServerAccount[] | null,
  isChosenServer: boolean,
): TracearrServerUser | undefined {
  if (isChosenServer) {
    const matchingUsers = users.filter(
      (user) =>
        user.friendlyName === stream.username ||
        user.username === stream.username,
    )

    return matchingUsers.length === 1 ? matchingUsers[0] : undefined
  }

  const identityIds = new Set(
    (accounts ?? [])
      .filter(
        (account) =>
          account.serverId === stream.server_id &&
          account.names.includes(stream.username),
      )
      .map((account) => account.identityId),
  )
  const [identityId] = identityIds

  return identityIds.size === 1
    ? users.find((user) => user.identityId === identityId)
    : undefined
}

// Only the chosen server's streams keep their own rating keys, as another
// server's would open the wrong item
type StreamItem = {
  isChosenServer: boolean
  // For another server's stream, the same item on the chosen server
  ratingKey?: string | null
}

function toSession(
  stream: TracearrStream,
  user: TracearrServerUser | undefined,
  baseUrl: string,
  { isChosenServer, ratingKey }: StreamItem = { isChosenServer: true },
): ActivitySession {
  const durationMs = stream.duration_ms ?? 0
  const videoDecision = stream.video_decision
    ? DECISIONS[stream.video_decision]
    : ''
  const audioDecision = stream.audio_decision
    ? DECISIONS[stream.audio_decision]
    : ''
  const isEpisode = stream.media_type === 'episode'
  const streamHeight = stream.stream_video_details?.height
  const streamChannels = stream.stream_audio_details?.channels
  const { sourceContainer, streamContainer, containerDecision } =
    stream.transcode_info ?? {}
  // Plex sends subtitles alone through the transcoder too, and that session
  // then reports the subtitle format as the container
  const isSubtitleOnly =
    !!streamContainer &&
    streamContainer.toLowerCase() === stream.subtitle_info?.codec?.toLowerCase()

  return {
    audio_atmos: stream.source_audio_details?.atmos ?? false,
    audio_channel_layout: stream.audio_channels_display ?? '',
    audio_codec: stream.source_audio_codec ?? '',
    bandwidth: String(stream.bitrate ?? ''),
    bitrate: String(
      stream.source_video_details?.bitrate ?? stream.bitrate ?? '',
    ),
    container: sourceContainer ?? '',
    duration: durationMs ? String(durationMs) : undefined,
    friendly_name: stream.username,
    grandparent_rating_key:
      (isChosenServer && toSourceId(stream.grandparent_rating_key)) ||
      undefined,
    // Tracearr already resolves an episode's poster to the show's.
    grandparent_thumb: '',
    grandparent_title:
      (isEpisode ? stream.show_title : stream.artist_name) ?? '',
    guids: toGuids(stream),
    media_index: isEpisode ? stream.episode_number : null,
    media_type: stream.media_type,
    parent_media_index: isEpisode ? stream.season_number : null,
    parent_rating_key:
      (isChosenServer && toSourceId(stream.parent_rating_key)) || undefined,
    parent_title: isEpisode
      ? stream.season_number !== null
        ? `Season ${stream.season_number}`
        : undefined
      : (stream.album_name ?? undefined),
    player: stream.player ?? stream.device ?? '',
    product: stream.product ?? '',
    progress_percent: durationMs
      ? String(Math.round((stream.progress_ms * 100) / durationMs))
      : '0',
    quality_profile: '',
    rating_key: toSourceId(isChosenServer ? stream.rating_key : ratingKey),
    session_key: stream.id,
    state: stream.state,
    // Only stream details for a transcode, which drops Atmos unless it says
    stream_audio_atmos:
      stream.stream_audio_details?.atmos ??
      (audioDecision !== 'transcode' && !!stream.source_audio_details?.atmos),
    stream_audio_channel_layout: streamChannels
      ? (CHANNEL_LAYOUTS[streamChannels] ?? `${streamChannels}ch`)
      : '',
    stream_audio_codec: stream.stream_audio_codec ?? '',
    stream_audio_decision: audioDecision,
    stream_audio_language:
      stream.stream_audio_details?.language ??
      stream.source_audio_details?.language ??
      '',
    stream_bitrate: String(stream.bitrate ?? ''),
    stream_container:
      (isSubtitleOnly ? sourceContainer : streamContainer) ?? '',
    stream_container_decision: isSubtitleOnly
      ? 'direct play'
      : (containerDecision ?? ''),
    stream_subtitle_codec: stream.subtitle_info?.codec ?? '',
    stream_subtitle_decision: stream.subtitle_info?.decision ?? '',
    stream_subtitle_language: stream.subtitle_info?.language ?? '',
    stream_video_codec: stream.stream_video_codec ?? '',
    stream_video_decision: videoDecision,
    stream_video_dynamic_range: stream.stream_video_details?.dynamicRange ?? '',
    stream_video_full_resolution: streamHeight ? `${streamHeight}p` : '',
    subtitle_codec: stream.subtitle_info?.codec ?? '',
    thumb: getPosterUrl(stream, baseUrl),
    title: stream.media_title,
    transcode_decision: getTranscodeDecision(stream) ?? 'direct play',
    user_id: toSourceId(user?.userId),
    user_thumb: toAbsoluteUrl(
      stream.user_avatar_url ?? stream.user_thumb,
      baseUrl,
    ),
    video_codec: stream.source_video_codec ?? '',
    video_dynamic_range: stream.source_video_details?.dynamicRange ?? '',
    video_full_resolution: stream.resolution ?? '',
    view_offset: String(stream.progress_ms),
    year: stream.year,
  }
}

const getStreams = cached<Activity>(
  'streams',
  async () => {
    const [serverIds, users, list] = await Promise.all([
      getCountedServerIds(),
      getTracearrServerUsers(),
      getServerUsers(),
    ])

    if (!serverIds) {
      return null
    }

    // One server's streams can be asked for alone, and several only with
    // every server's
    const res = await fetchTracearr<TracearrStreamsResponse>('streams', {
      server_id: serverIds.length === 1 ? serverIds[0] : undefined,
    })

    if (!res) {
      return null
    }

    const baseUrl = getTracearrUrl()
    const sessions = await Promise.all(
      (res.data ?? [])
        .filter((stream) => serverIds.includes(stream.server_id))
        .map(async (stream) => {
          const isChosenServer = stream.server_id === serverIds[0]
          const ratingKey =
            isChosenServer || !stream.media_id
              ? null
              : getChosenServerRatingKey(
                  await fetchMedia(stream.media_id),
                  serverIds[0],
                )
          const user = findStreamUser(
            stream,
            users,
            list?.accounts ?? null,
            isChosenServer,
          )

          return toSession(stream, user, baseUrl, { isChosenServer, ratingKey })
        }),
    )

    return {
      sessions,
      stream_count: sessions.length,
    }
  },
  ACTIVITY_CACHE_TTL,
)

export async function getTracearrActivity(): Promise<Activity | null> {
  return getStreams()
}
