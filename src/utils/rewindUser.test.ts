import { describe, expect, it } from 'vitest'
import { getOwnRewindUser, getRewindUserName } from './rewindUser'

describe('getRewindUserName', () => {
  it("takes the source's friendly name", () => {
    expect(
      getRewindUserName(
        { friendly_name: 'Rauno T', username: 'raunot' },
        'Rauno Tegelmann',
      ),
    ).toBe('Rauno T')
  })

  it('falls back to the username without a friendly name', () => {
    expect(
      getRewindUserName(
        { friendly_name: '', username: 'raunot' },
        'Rauno Tegelmann',
      ),
    ).toBe('raunot')
  })

  it("falls back to the account's name for a user the source doesn't know", () => {
    expect(getRewindUserName(undefined, 'Rauno Tegelmann')).toBe(
      'Rauno Tegelmann',
    )
    expect(getRewindUserName(undefined)).toBe('')
  })
})

describe('getOwnRewindUser', () => {
  it('gets the name and picture from the source user', () => {
    expect(
      getOwnRewindUser(
        [
          {
            user_id: '42',
            friendly_name: 'Sam Rivera',
            username: 'sam',
            thumb: '/avatar',
          },
        ],
        '42',
        'Account name',
      ),
    ).toEqual({ name: 'Sam Rivera', image: '/avatar' })
  })

  it("falls back to the account's name when the source user isn't found", () => {
    expect(getOwnRewindUser([], '42', 'Account name')).toEqual({
      name: 'Account name',
      image: undefined,
    })
  })
})
