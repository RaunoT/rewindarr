import {
  ItemRow,
  MediaServer,
  PlexOwnerCandidate,
  ServerMembership,
  StatsSource,
} from '@/types/statsSource'
import {
  claimTracearrOwner,
  clearTracearrOwner,
  getClaimableTracearrOwner,
  getTracearrActivity,
  getTracearrFirstPlay,
  getTracearrHistoryReaders,
  getTracearrKey,
  getTracearrLibraries,
  getTracearrLibrariesSize,
  getTracearrMedia,
  getTracearrPlays,
  getTracearrServerUsers,
  getTracearrUser,
  getTracearrUsers,
  isTracearrReachable,
} from './fetchTracearr'
import { SourceMediaData } from './getMediaAdditionalData'
import getSettings from './getSettings'
import {
  fetchLivePlexServerId,
  fetchMediaServerId,
  verifyLivePlexAdminAccess,
} from './mediaServer'
import { getMediaServerUrl } from './mediaServerName'
import {
  createPlayStats,
  filterPlays,
  LIBRARY_PLAY_TYPES,
  toInactiveUserRow,
} from './playStats'
import { getSnapshot, isString, saveSnapshot } from './sourceSnapshot'
import { normalizeUrl } from './url'

// The saved ID stands in while the media server is down
async function getMediaServer(): Promise<MediaServer | null> {
  const connection = getSettings().connection
  const type = connection.mediaServerType
  const url = getMediaServerUrl(connection)

  if (!url) {
    return null
  }

  const key = `${type}|${url}|serverId`
  const fetched = await fetchMediaServerId(type, url)

  if (fetched) {
    void saveSnapshot(key, fetched)
  }

  const serverId = fetched ?? (await getSnapshot(key, isString))

  return serverId ? { type, id: serverId, url } : null
}

async function getServerUser(userId: string): Promise<ServerMembership> {
  const user = await getTracearrUser(userId)

  if (user === null) {
    return { status: 'unavailable' }
  }

  if (!user) {
    return { status: 'notMember' }
  }

  return {
    status: 'member',
    isAdmin: user.isAdmin,
    ...(user.fromSavedBinding && { needsOwnerRevalidation: true }),
  }
}

type TracearrPlexContext = {
  statisticsSource: string
  mediaServerType: string
  tracearrUrl: string
  tracearrServerId: string
  plexUrl: string
}

function readTracearrPlexContext(): TracearrPlexContext {
  const {
    statisticsSource,
    mediaServerType,
    tracearrUrl,
    tracearrServerId,
    plexUrl,
  } = getSettings().connection

  return {
    statisticsSource,
    mediaServerType,
    tracearrUrl: normalizeUrl(tracearrUrl),
    tracearrServerId,
    plexUrl: normalizeUrl(plexUrl),
  }
}

function isSameContext(expected: TracearrPlexContext): boolean {
  const current = readTracearrPlexContext()

  return (
    current.statisticsSource === expected.statisticsSource &&
    current.mediaServerType === expected.mediaServerType &&
    current.tracearrUrl === expected.tracearrUrl &&
    current.tracearrServerId === expected.tracearrServerId &&
    current.plexUrl === expected.plexUrl
  )
}

async function verifyLivePlexOwnership(
  plexUrl: string,
  candidate: PlexOwnerCandidate,
): Promise<'ok' | 'denied' | 'unavailable'> {
  const ownedServers = await candidate.getOwnedServers()

  if (!ownedServers) {
    return 'unavailable'
  }

  if (ownedServers.length === 0) {
    return 'denied'
  }

  const machineId = await fetchLivePlexServerId(plexUrl)

  if (!machineId) {
    return 'unavailable'
  }

  const ownedServer = ownedServers.find((server) => server.id === machineId)

  if (!ownedServer) {
    return 'denied'
  }

  return verifyLivePlexAdminAccess(plexUrl, ownedServer.accessToken)
}

function warnMissingPlexUrl(): void {
  console.warn(
    '[AUTH] - Tracearr has an unlinked Plex server owner, but no Plex URL is configured to verify ownership. Set connection.plexUrl in config/settings.json (or Rewindarr settings) using http:// for a local IP or a valid HTTPS hostname, or link the owner account with Plex in Tracearr.',
  )
}

function sameBinding(
  a?: { identityId: string; plexId: string },
  b?: { identityId: string; plexId: string },
): boolean {
  return (
    (!a && !b) ||
    (!!a && !!b && a.identityId === b.identityId && a.plexId === b.plexId)
  )
}

// Binds (or transfers) an unlinked Plex server owner in Tracearr once live
// `/identity`, plex.tv ownership, and live `/accounts` admin access confirm
// the signing-in account owns the configured Plex server.
async function claimPlexOwner(
  candidate: PlexOwnerCandidate,
): Promise<ServerMembership> {
  const context = readTracearrPlexContext()
  const lookup = await getClaimableTracearrOwner(candidate.userId)

  if (lookup.status === 'unavailable') {
    return { status: 'unavailable' }
  }

  if (lookup.status === 'none') {
    return { status: 'notMember' }
  }

  if (!context.plexUrl) {
    warnMissingPlexUrl()

    return { status: 'notMember' }
  }

  const verification = await verifyLivePlexOwnership(context.plexUrl, candidate)

  if (verification === 'unavailable') {
    return { status: 'unavailable' }
  }

  if (verification === 'denied') {
    return { status: 'notMember' }
  }

  if (!isSameContext(context)) {
    return { status: 'notMember' }
  }

  const freshLookup = await getClaimableTracearrOwner(candidate.userId, {
    fresh: true,
  })

  if (freshLookup.status === 'unavailable') {
    return { status: 'unavailable' }
  }

  if (!isSameContext(context)) {
    return { status: 'notMember' }
  }

  if (
    freshLookup.status === 'none' ||
    freshLookup.owner.historyKey !== lookup.owner.historyKey ||
    freshLookup.owner.serverId !== lookup.owner.serverId ||
    freshLookup.owner.identityId !== lookup.owner.identityId ||
    !sameBinding(freshLookup.owner.storedBinding, lookup.owner.storedBinding)
  ) {
    return { status: 'notMember' }
  }

  const claimed = await claimTracearrOwner(
    lookup.owner.historyKey,
    lookup.owner.identityId,
    candidate.userId,
    {
      expectedPrevious: lookup.owner.storedBinding,
      canCommit: () => isSameContext(context),
    },
  )

  return claimed ? { status: 'member', isAdmin: true } : { status: 'notMember' }
}

// Revalidates an admin resolved only from a saved owner binding on fresh login,
// clearing stale bindings if Plex ownership has changed.
async function revalidatePlexOwner(
  candidate: PlexOwnerCandidate,
): Promise<ServerMembership> {
  const context = readTracearrPlexContext()
  const lookup = await getClaimableTracearrOwner(candidate.userId)

  if (lookup.status === 'unavailable') {
    return { status: 'unavailable' }
  }

  if (
    lookup.status !== 'found' ||
    !lookup.owner.resolvedFromSavedBinding ||
    lookup.owner.storedBinding?.plexId !== candidate.userId
  ) {
    return { status: 'notMember' }
  }

  if (!context.plexUrl) {
    warnMissingPlexUrl()

    return { status: 'notMember' }
  }

  const verification = await verifyLivePlexOwnership(context.plexUrl, candidate)

  if (verification === 'unavailable') {
    return { status: 'unavailable' }
  }

  if (verification === 'denied') {
    await clearTracearrOwner(
      lookup.owner.historyKey,
      lookup.owner.storedBinding,
      { canCommit: () => isSameContext(context) },
    )

    return { status: 'notMember' }
  }

  if (!isSameContext(context)) {
    return { status: 'notMember' }
  }

  const freshLookup = await getClaimableTracearrOwner(candidate.userId, {
    fresh: true,
  })

  if (freshLookup.status === 'unavailable') {
    return { status: 'unavailable' }
  }

  if (!isSameContext(context)) {
    return { status: 'notMember' }
  }

  if (
    freshLookup.status !== 'found' ||
    !freshLookup.owner.resolvedFromSavedBinding ||
    freshLookup.owner.historyKey !== lookup.owner.historyKey ||
    freshLookup.owner.identityId !== lookup.owner.identityId ||
    freshLookup.owner.storedBinding?.plexId !== candidate.userId
  ) {
    return { status: 'notMember' }
  }

  return { status: 'member', isAdmin: true }
}

// Tracearr's plays already carry the poster.
export async function getTracearrMediaData(
  item: ItemRow,
): Promise<SourceMediaData> {
  return {
    thumb: item.thumb,
    ...(await getTracearrMedia(item.media_id)),
  }
}

async function getTracearrInactiveUser(
  userId: string,
): Promise<ItemRow | null> {
  const users = await getTracearrUsers()
  const user = users.find((user) => user.user_id === userId)

  // A user Tracearr doesn't list would get an empty row in the rankings
  if (!user) {
    return null
  }

  return toInactiveUserRow(user)
}

// Tracearr's libraries each span every library of a media type
const playStats = createPlayStats({
  getPlays: async (since, libraries) =>
    filterPlays(await getTracearrPlays(since), {
      since,
      mediaTypes: libraries?.map(
        (library) => LIBRARY_PLAY_TYPES[library.section_type],
      ),
    }),
  getUsers: getTracearrServerUsers,
  getMediaData: getTracearrMediaData,
})
const tracearrSource: StatsSource = {
  ...playStats,
  getMediaServer,
  // Tracearr doesn't know which libraries are shared with a user.
  getLibraries: getTracearrLibraries,
  getLibrariesSize: getTracearrLibrariesSize,
  getUsers: getTracearrUsers,
  getServerUser,
  claimPlexOwner,
  revalidatePlexOwner,
  getActivity: getTracearrActivity,
  getInactiveUser: getTracearrInactiveUser,
  getFirstPlay: getTracearrFirstPlay,
  getHistoryReaders: async () => getTracearrHistoryReaders(),
  isReachable: isTracearrReachable,
  getSnapshotKey: getTracearrKey,
}

export default tracearrSource
