import { describe, expect, it } from 'vitest'
import {
  addDays,
  daysBetween,
  pairwiseTieStrength,
  relationshipStrength,
  tieStrengthTier,
} from './strength'

describe('relationship strength math', () => {
  it('returns null when there is no signal at all', () => {
    expect(relationshipStrength({ recentInteractions: 0, daysSinceLast: null, openTasks: 0 })).toBeNull()
  })

  it('scores a frequent, recent, collaborating contact at the top', () => {
    expect(relationshipStrength({ recentInteractions: 5, daysSinceLast: 5, openTasks: 3 })).toBe(5)
  })

  it('scores a lapsed, low-frequency contact near the bottom', () => {
    // 1 interaction (+1), last seen 200d ago (+0), no open tasks -> score 1.
    expect(relationshipStrength({ recentInteractions: 1, daysSinceLast: 200, openTasks: 0 })).toBe(1)
  })

  it('rewards recency in tiers', () => {
    const base = { recentInteractions: 1, openTasks: 0 }
    expect(relationshipStrength({ ...base, daysSinceLast: 10 })).toBe(3) // 1 + 3 = 4 -> 3
    expect(relationshipStrength({ ...base, daysSinceLast: 60 })).toBe(2) // 1 + 2 = 3 -> 2
    expect(relationshipStrength({ ...base, daysSinceLast: 150 })).toBe(2) // 1 + 1 = 2 -> 2
    expect(relationshipStrength({ ...base, daysSinceLast: 300 })).toBe(1) // 1 + 0 = 1 -> 1
  })

  it('still scores collaboration when there are no interactions', () => {
    // openTasks alone is a signal, so strength is not null.
    expect(relationshipStrength({ recentInteractions: 0, daysSinceLast: null, openTasks: 2 })).toBe(2)
  })

  it('does whole-day date math in UTC', () => {
    expect(daysBetween('2026-04-01T00:00:00.000Z', '2026-04-11T00:00:00.000Z')).toBe(10)
    expect(daysBetween('2026-04-11T00:00:00.000Z', '2026-04-01T00:00:00.000Z')).toBe(-10)
    expect(addDays('2026-04-01T12:00:00.000Z', 7)).toBe('2026-04-08T12:00:00.000Z')
  })

  it('honors optional explicitStrength floor without breaking null/computed behavior', () => {
    expect(
      relationshipStrength({
        recentInteractions: 0,
        daysSinceLast: null,
        openTasks: 0,
        explicitStrength: 5,
      }),
    ).toBe(5)
    expect(
      relationshipStrength({
        recentInteractions: 1,
        daysSinceLast: 200,
        openTasks: 0,
        explicitStrength: 4,
      }),
    ).toBe(4)
    expect(
      relationshipStrength({
        recentInteractions: 5,
        daysSinceLast: 5,
        openTasks: 2,
        explicitStrength: 3,
      }),
    ).toBe(5)
  })
})

describe('pairwiseTieStrength', () => {
  it('returns 0 when no signals exist', () => {
    expect(pairwiseTieStrength({})).toEqual({
      score: 0,
      strength: 0,
      summary: '',
      reasons: [],
    })
  })

  it('scores active vs ended-only explicit relationships and multi-kind bonus', () => {
    const closeFriend = pairwiseTieStrength({
      explicitRelationships: [{ kind: 'close_friend' }],
    })
    expect(closeFriend.score).toBe(90)
    expect(closeFriend.strength).toBe(5)
    expect(closeFriend.summary).toBe('Close friend')

    const endedOnly = pairwiseTieStrength({
      explicitRelationships: [{ kind: 'colleague', endedOn: '2023-01-01' }],
    })
    expect(endedOnly.score).toBe(36)
    expect(endedOnly.strength).toBe(2)
    expect(endedOnly.summary).toBe('Former colleague')

    const multiKind = pairwiseTieStrength({
      explicitRelationships: [{ kind: 'friend' }, { kind: 'cofounder' }],
    })
    // 4 * 18 + 5 = 77
    expect(multiKind.score).toBe(77)
    expect(multiKind.strength).toBe(4)
  })

  it('weights shared interactions by group size and recency, ignoring >20 broadcasts', () => {
    const broadcastOnly = pairwiseTieStrength({
      sharedInteractions: [
        { participantCount: 21, daysAgo: 1 },
        { participantCount: 50, daysAgo: 2 },
      ],
    })
    expect(broadcastOnly.score).toBe(0)
    expect(broadcastOnly.strength).toBe(0)

    const oneOnOneRecent = pairwiseTieStrength({
      sharedInteractions: [{ participantCount: 2, daysAgo: 10 }],
    })
    // 1.0 * 1.0 * 18 = 18
    expect(oneOnOneRecent.score).toBe(18)
    expect(oneOnOneRecent.summary).toBe('1 1:1 interaction')

    const mixedGroup = pairwiseTieStrength({
      sharedInteractions: [
        { participantCount: 4, daysAgo: 60 }, // 0.65 * 0.8 = 0.52
        { participantCount: 8, daysAgo: 150 }, // 0.30 * 0.6 = 0.18
        { participantCount: 15, daysAgo: 300 }, // 0.08 * 0.4 = 0.032
        { participantCount: 2, daysAgo: 500 }, // 1.0 * 0.25 = 0.25
      ],
    })
    // total weighted = 0.982 -> round(0.982 * 18) = 18
    expect(mixedGroup.score).toBe(18)
    expect(mixedGroup.summary).toBe('2 small-group interactions')

    const cappedInteractions = pairwiseTieStrength({
      sharedInteractions: Array.from({ length: 10 }, () => ({ participantCount: 2, daysAgo: 5 })),
    })
    expect(cappedInteractions.score).toBe(70)
    expect(cappedInteractions.strength).toBe(4)
  })

  it('scores shared organizations (capped at 40) and shared projects (capped at 28)', () => {
    const orgs = pairwiseTieStrength({
      sharedOrganizations: [
        { name: 'Acme', relation: 'both_current' },
        { name: 'Beta', relation: 'both_current' },
      ],
    })
    expect(orgs.score).toBe(40)
    expect(orgs.strength).toBe(3)
    expect(orgs.summary).toBe('Both at Acme · Both at Beta')

    const overlappingAndAlumni = pairwiseTieStrength({
      sharedOrganizations: [
        { name: 'Acme', relation: 'overlapping' }, // +18
        { name: 'Gamma', relation: 'alumni' }, // +10
      ],
      sharedProjects: [{ name: 'Atlas' }, { name: 'Boreal' }, { name: 'Cedar' }], // cap +28
    })
    expect(overlappingAndAlumni.score).toBe(56)
    expect(overlappingAndAlumni.strength).toBe(3)
    expect(overlappingAndAlumni.summary).toContain('Worked together at Acme')
    expect(overlappingAndAlumni.summary).toContain('Both alumni of Gamma')
    expect(overlappingAndAlumni.summary).toContain('3 shared projects')
  })

  it('applies selfStrengthFloor and caps total score at 100', () => {
    const floored = pairwiseTieStrength({ selfStrengthFloor: 4 })
    expect(floored.score).toBe(72)
    expect(floored.strength).toBe(4)

    const capped = pairwiseTieStrength({
      explicitRelationships: [{ kind: 'close_friend', strength: 5 }],
      sharedInteractions: [{ participantCount: 2, daysAgo: 2 }],
      sharedOrganizations: [{ name: 'Acme', relation: 'both_current' }],
      sharedProjects: [{ name: 'Atlas' }],
    })
    expect(capped.score).toBe(100)
    expect(capped.strength).toBe(5)

    expect(tieStrengthTier(80)).toBe(5)
    expect(tieStrengthTier(60)).toBe(4)
    expect(tieStrengthTier(40)).toBe(3)
    expect(tieStrengthTier(20)).toBe(2)
    expect(tieStrengthTier(1)).toBe(1)
    expect(tieStrengthTier(0)).toBe(0)
  })
})
