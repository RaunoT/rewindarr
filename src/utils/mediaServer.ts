import { MediaServerType } from '@/types/settings'
import { isCertificateError, isTimeoutError } from './connectionErrors'
import { isGatewayError, isHostDown, markHostDown } from './hostBackoff'
import { normalizeUrl } from './url'

const IDENTITY_TIMEOUT_MS = 10_000
const MAX_CAUSE_DEPTH = 5
// Both answer without a token. Plex's /identity has the machine identifier
// its links need, Jellyfin's public system info the ID its web app uses.
const IDENTITY_PATHS: Record<MediaServerType, string> = {
  plex: '/identity',
  jellyfin: '/System/Info/Public',
}

export function getIdentityPath(type: MediaServerType): string {
  return IDENTITY_PATHS[type]
}

export function readServerId(type: MediaServerType, data: unknown): string {
  const id =
    type === 'plex'
      ? (data as { MediaContainer?: { machineIdentifier?: unknown } })
          ?.MediaContainer?.machineIdentifier
      : (data as { Id?: unknown })?.Id

  return typeof id === 'string' ? id : ''
}

export async function fetchMediaServerId(
  type: MediaServerType,
  url: string,
): Promise<string | null> {
  const tag = `[${type.toUpperCase()}]`

  if (isHostDown(url)) {
    return null
  }

  let res: Response | undefined

  try {
    res = await fetch(`${url}${getIdentityPath(type)}`, {
      headers: {
        Accept: 'application/json',
      },
      next: {
        revalidate: 3600,
      },
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    })

    if (!res.ok) {
      if (isGatewayError(res.status)) {
        markHostDown(url)
      }

      console.error(
        `${tag} - Couldn't get server ID from ${url}!`,
        res.status,
        res.statusText,
      )

      return null
    }

    return readServerId(type, await res.json()) || null
  } catch (error) {
    if (!res) {
      markHostDown(url)
    }

    if (isTimeoutError(error)) {
      console.error(
        `${tag} - Getting server ID from ${url} timed out after ${IDENTITY_TIMEOUT_MS / 1000}s!`,
      )
    } else {
      console.error(`${tag} - Couldn't get server ID from ${url}!`, error)
    }

    return null
  }
}

export type PlexAdminAccessResult = 'ok' | 'denied' | 'unavailable'

function hasPlexDirectMismatch(error: unknown): boolean {
  let current = error

  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) {
      return false
    }

    const { code, cert, cause } = current as {
      code?: unknown
      cert?: { subjectaltname?: unknown }
      cause?: unknown
    }

    if (
      code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
      (typeof cert?.subjectaltname === 'string' &&
        cert.subjectaltname.includes('.plex.direct'))
    ) {
      return true
    }

    current = cause
  }

  return false
}

function logLivePlexError(
  action: string,
  baseUrl: string,
  error: unknown,
): void {
  if (isCertificateError(error)) {
    if (hasPlexDirectMismatch(error)) {
      console.error(
        `[PLEX] - ${action} at ${baseUrl} failed TLS certificate verification! Plex's built-in certificate only matches *.plex.direct hostnames, not raw IP addresses. Use http:// for a local IP (when Plex's Secure connections is Preferred), or a matching *.plex.direct / HTTPS hostname.`,
        error,
      )
    } else {
      console.error(
        `[PLEX] - ${action} at ${baseUrl} failed TLS certificate verification! Check that connection.plexUrl uses a URL with a valid certificate, or http:// on the local network if Plex allows it.`,
        error,
      )
    }

    return
  }

  console.error(`[PLEX] - ${action} at ${baseUrl}!`, error)
}

// Reads the live machineIdentifier from Plex without snapshots or backoff,
// used to verify server ownership during login.
export async function fetchLivePlexServerId(
  url: string,
): Promise<string | null> {
  const baseUrl = normalizeUrl(url)

  if (!baseUrl) {
    return null
  }

  try {
    const res = await fetch(`${baseUrl}${getIdentityPath('plex')}`, {
      headers: {
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    })

    if (!res.ok) {
      await res.body?.cancel()
      console.error(
        `[PLEX] - Couldn't verify live server ID at ${baseUrl}!`,
        res.status,
        res.statusText,
      )

      return null
    }

    return readServerId('plex', await res.json()) || null
  } catch (error) {
    logLivePlexError("Couldn't verify live server ID", baseUrl, error)

    return null
  }
}

// Verifies live admin access on Plex's admin-only `/accounts` endpoint
// (confirming Account ID 1 is returned) without following token redirects.
export async function verifyLivePlexAdminAccess(
  url: string,
  token: string,
): Promise<PlexAdminAccessResult> {
  if (!token) {
    return 'denied'
  }

  const baseUrl = normalizeUrl(url)

  if (!baseUrl) {
    return 'unavailable'
  }

  try {
    const res = await fetch(`${baseUrl}/accounts`, {
      headers: {
        Accept: 'application/json',
        'X-Plex-Token': token,
      },
      cache: 'no-store',
      // Never follow redirects carrying a server access token.
      redirect: 'manual',
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    })

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel()

      return 'denied'
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel()
      console.error(
        `[PLEX] - Couldn't verify owner account at ${baseUrl}! Redirects are not followed when verifying with a Plex token; set connection.plexUrl to the final URL.`,
      )

      return 'unavailable'
    }

    if (!res.ok) {
      await res.body?.cancel()
      console.error(
        `[PLEX] - Couldn't verify owner account at ${baseUrl}!`,
        res.status,
        res.statusText,
      )

      return 'unavailable'
    }

    const data = (await res.json()) as {
      MediaContainer?: { Account?: unknown }
    }
    const accounts = data?.MediaContainer?.Account

    if (!Array.isArray(accounts)) {
      return 'unavailable'
    }

    const hasOwnerAccount = accounts.some(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        String((entry as { id?: unknown }).id) === '1',
    )

    return hasOwnerAccount ? 'ok' : 'unavailable'
  } catch (error) {
    logLivePlexError("Couldn't verify owner account", baseUrl, error)

    return 'unavailable'
  }
}

// Jellyfin keeps IDs without dashes, but some clients write them with
export function normalizeJellyfinId(id: string): string {
  return id.replaceAll('-', '').toLowerCase()
}
