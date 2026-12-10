import { authOptions } from '@/lib/auth'
import {
  ItemRow,
  LibrariesQuery,
  Library,
  MediaServer,
  ServerMembership,
  StatsSource,
} from '@/types/statsSource'
import { getServerSession } from 'next-auth'
import { getJellyfinLibraryAccess } from './fetchJellyfin'
import {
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
  getUnlinkedTracearrOwner,
  isInTracearrLibraries,
  isMediaTypeLibrary,
  isTracearrReachable,
  saveUnlinkedTracearrOwner,
} from './fetchTracearr'
import { SourceMediaData } from './getMediaAdditionalData'
import getSettings from './getSettings'
import { fetchMediaServerId, normalizeJellyfinId } from './mediaServer'
import { getMediaServerUrl } from './mediaServerName'
import { createPlayStats, filterPlays, toInactiveUserRow } from './playStats'
import { getSnapshot, isString, saveSnapshot } from './sourceSnapshot'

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

  return user
    ? { status: 'member', isAdmin: user.isAdmin }
    : { status: 'notMember' }
}

// Tracearr has no Plex account for a server owner who signs in to it with a
// local account, so the owner proves on sign-in that plex.tv lists the
// configured server as theirs, and their ID is saved for the owner's row.
// Shared users Tracearr already knows aren't asked.
async function checkPlexOwner(
  userId: string,
  getOwnedServerIds: () => Promise<string[] | null>,
): Promise<boolean> {
  const owner = await getUnlinkedTracearrOwner()

  if (!owner) {
    return true
  }

  const user = await getTracearrUser(userId)

  if (user && user.identityId !== owner.identityId) {
    return true
  }

  if (!getSettings().connection.plexUrl) {
    console.warn(
      "[AUTH] - Tracearr has no Plex account for the server owner, so they can't sign in without a Plex URL to check their ownership against. Set one in the connection settings, or sign in to Tracearr with Plex.",
    )

    return true
  }

  const [server, ownedServerIds] = await Promise.all([
    getMediaServer(),
    getOwnedServerIds(),
  ])

  if (!server || !ownedServerIds) {
    return false
  }

  if (ownedServerIds.includes(server.id)) {
    return (
      owner.userId === userId ||
      saveUnlinkedTracearrOwner({
        identityId: owner.identityId,
        plexId: userId,
      })
    )
  }

  return owner.userId !== userId || saveUnlinkedTracearrOwner(null)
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

// Tracearr doesn't know which libraries are shared with a user, but Jellyfin
// does when it has an API key. Libraries that each span a media type show to
// everyone.
async function getLibraries({ userId, isAll }: LibrariesQuery = {}): Promise<
  Library[]
> {
  const libraries = await getTracearrLibraries()
  const settings = getSettings()

  if (
    isAll ||
    settings.general.isOutsideAccess ||
    !settings.setupComplete ||
    libraries.every(isMediaTypeLibrary)
  ) {
    return libraries
  }

  const viewerId = userId ?? (await getServerSession(authOptions))?.user.id

  if (!viewerId) {
    return []
  }

  const access = await getJellyfinLibraryAccess(viewerId)

  if (!access) {
    console.warn(
      `[JELLYFIN] - Couldn't get the libraries of user ID ${viewerId}!`,
    )

    return []
  }

  return access === 'all'
    ? libraries
    : libraries.filter((library) =>
        access.includes(normalizeJellyfinId(library.section_id)),
      )
}

const playStats = createPlayStats({
  getPlays: async (since, libraries) => {
    const plays = filterPlays(await getTracearrPlays(since), { since })

    return libraries
      ? plays.filter((play) =>
          isInTracearrLibraries(play.libraryId, play.mediaType, libraries),
        )
      : plays
  },
  getUsers: getTracearrServerUsers,
  getMediaData: getTracearrMediaData,
})
const tracearrSource: StatsSource = {
  ...playStats,
  getMediaServer,
  getLibraries,
  getLibrariesSize: getTracearrLibrariesSize,
  getUsers: getTracearrUsers,
  getServerUser,
  checkPlexOwner,
  getActivity: getTracearrActivity,
  getInactiveUser: getTracearrInactiveUser,
  getFirstPlay: getTracearrFirstPlay,
  getHistoryReaders: async () => getTracearrHistoryReaders(),
  isReachable: isTracearrReachable,
  getSnapshotKey: getTracearrKey,
}

export default tracearrSource
