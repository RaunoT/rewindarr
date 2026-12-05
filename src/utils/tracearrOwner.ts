import fs from 'fs'
import path from 'path'
import { getErrorCode, replaceFile } from './files'

// The plex.tv account a Plex server owner proved on sign-in, for a Tracearr
// owner that Tracearr has no Plex account for
export type TracearrOwner = {
  identityId: string
  plexId: string
}

function getFilePath(): string {
  return path.join(process.cwd(), 'config/tracearr-owner.json')
}

function isOwner(value: unknown): value is TracearrOwner {
  const owner = value as Partial<TracearrOwner> | null

  return (
    typeof owner?.identityId === 'string' &&
    typeof owner.plexId === 'string' &&
    /^\d+$/.test(owner.plexId)
  )
}

function readOwners(): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(getFilePath(), 'utf8'))

    return typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {}
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      console.error("[TRACEARR] - Couldn't read the saved server owner!", error)
    }

    return {}
  }
}

// By Tracearr server, as `getTracearrKey` names it
export function getSavedTracearrOwner(key: string): TracearrOwner | undefined {
  const owner = readOwners()[key]

  return isOwner(owner) ? owner : undefined
}

// Null removes the server's owner. False when the file couldn't be written.
export async function saveTracearrOwner(
  key: string,
  owner: TracearrOwner | null,
): Promise<boolean> {
  const owners = readOwners()

  if (owner) {
    owners[key] = owner
  } else {
    delete owners[key]
  }

  try {
    await replaceFile(getFilePath(), JSON.stringify(owners, undefined, 2))

    return true
  } catch (error) {
    console.error("[TRACEARR] - Couldn't save the server owner!", error)

    return false
  }
}
