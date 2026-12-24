import { describe, expect, it } from 'vitest'
import { parsePendingRecomputePersonIds } from './archive-recompute'

describe('parsePendingRecomputePersonIds', () => {
  it('keeps the first occurrence of each trimmed id and drops blanks and non-strings', () => {
    expect(
      parsePendingRecomputePersonIds([' p2 ', 'p1', 7, null, '', '   ', 'p2', { id: 'p3' }, 'p3']),
    ).toEqual(['p2', 'p1', 'p3'])
  })

  it('degrades non-array stored values to an empty queue', () => {
    expect(parsePendingRecomputePersonIds(undefined)).toEqual([])
    expect(parsePendingRecomputePersonIds('p1')).toEqual([])
    expect(parsePendingRecomputePersonIds({ 0: 'p1' })).toEqual([])
  })
})
