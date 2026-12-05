import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSavedTracearrOwner, saveTracearrOwner } from './tracearrOwner'

const KEY = 'tracearr|http://tracearr:3000|s1'
const OWNER = { identityId: 'owner', plexId: '7' }

let directory: string

function filePath() {
  return path.join(directory, 'config/tracearr-owner.json')
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rewindarr-owner-'))
  fs.mkdirSync(path.join(directory, 'config'))
  vi.spyOn(process, 'cwd').mockReturnValue(directory)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(directory, { recursive: true, force: true })
})

describe('tracearrOwner', () => {
  it('has no owner before one is saved', () => {
    expect(getSavedTracearrOwner(KEY)).toBeUndefined()
    expect(console.error).not.toHaveBeenCalled()
  })

  it('saves an owner by server and forgets them', async () => {
    await saveTracearrOwner(KEY, OWNER)
    await saveTracearrOwner('other', { identityId: 'x', plexId: '8' })

    expect(getSavedTracearrOwner(KEY)).toEqual(OWNER)

    await saveTracearrOwner(KEY, null)

    expect(getSavedTracearrOwner(KEY)).toBeUndefined()
    expect(getSavedTracearrOwner('other')).toEqual({
      identityId: 'x',
      plexId: '8',
    })
  })

  it('ignores a file that is not a list of owners', () => {
    fs.writeFileSync(filePath(), JSON.stringify({ [KEY]: { plexId: 'x' } }))

    expect(getSavedTracearrOwner(KEY)).toBeUndefined()

    fs.writeFileSync(filePath(), 'not json')

    expect(getSavedTracearrOwner(KEY)).toBeUndefined()
  })
})
