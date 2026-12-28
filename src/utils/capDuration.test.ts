import { Play } from '@/types/playHistory'
import { describe, expect, it } from 'vitest'
import { capDuration } from './playStats'

const play = (durationMs: number, lengthMs: number | null) =>
  ({ durationMs, lengthMs }) as Play

describe('capDuration', () => {
  it("counts a play for no longer than the item's length", () => {
    expect(capDuration(play(45_000_000, 1_200_000)).durationMs).toBe(1_200_000)
    expect(capDuration(play(600_000, 1_200_000)).durationMs).toBe(600_000)
    expect(capDuration(play(45_000_000, null)).durationMs).toBe(45_000_000)
  })
})
