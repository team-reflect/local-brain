import { describe, expect, it } from 'vitest'
import { ValidationError } from '../../validation'
import {
  CANONICAL_RELATIONSHIP_KINDS,
  canonicalizeRelationshipEndpoints,
  defaultDirectionForKind,
  defaultStrengthForKind,
  DIRECTED_RELATIONSHIP_KINDS,
  effectiveRelationshipStrength,
  formatRelationshipKindLabel,
  normalizeRelationshipKind,
  validateNewPersonRelationship,
  validatePersonRelationshipPatch,
} from './validators'

describe('person relationship validators', () => {
  it('exposes the canonical and directed relationship kind lists', () => {
    expect(CANONICAL_RELATIONSHIP_KINDS).toEqual([
      'close_friend',
      'friend',
      'spouse',
      'partner',
      'family',
      'cofounder',
      'colleague',
      'classmate',
      'neighbor',
      'advisor',
      'investor',
      'mentor',
      'reports_to',
      'introduced_by',
      'knows',
    ])
    expect(DIRECTED_RELATIONSHIP_KINDS).toEqual([
      'introduced_by',
      'reports_to',
      'mentor',
      'advisor',
      'investor',
    ])
  })

  it('normalizes relationship kinds to lowercase snake_case and rejects blanks', () => {
    expect(normalizeRelationshipKind('Close Friend')).toBe('close_friend')
    expect(normalizeRelationshipKind('  reports-to  ')).toBe('reports_to')
    expect(normalizeRelationshipKind('Co__Founder!')).toBe('co_founder')
    expect(() => normalizeRelationshipKind('')).toThrow(ValidationError)
    expect(() => normalizeRelationshipKind('   ')).toThrow(ValidationError)
    expect(() => normalizeRelationshipKind('---')).toThrow(ValidationError)
  })

  it('computes default direction and default strength by kind', () => {
    for (const kind of DIRECTED_RELATIONSHIP_KINDS) {
      expect(defaultDirectionForKind(kind)).toBe('directed')
    }
    expect(defaultDirectionForKind('friend')).toBe('undirected')
    expect(defaultDirectionForKind('close_friend')).toBe('undirected')
    expect(defaultDirectionForKind('college_roommate')).toBe('undirected')

    expect(defaultStrengthForKind('spouse')).toBe(5)
    expect(defaultStrengthForKind('partner')).toBe(5)
    expect(defaultStrengthForKind('family')).toBe(5)
    expect(defaultStrengthForKind('close_friend')).toBe(5)
    expect(defaultStrengthForKind('cofounder')).toBe(4)
    expect(defaultStrengthForKind('friend')).toBe(4)
    expect(defaultStrengthForKind('colleague')).toBe(3)
    expect(defaultStrengthForKind('classmate')).toBe(3)
    expect(defaultStrengthForKind('neighbor')).toBe(3)
    expect(defaultStrengthForKind('advisor')).toBe(3)
    expect(defaultStrengthForKind('investor')).toBe(3)
    expect(defaultStrengthForKind('mentor')).toBe(3)
    expect(defaultStrengthForKind('reports_to')).toBe(3)
    expect(defaultStrengthForKind('introduced_by')).toBe(3)
    expect(defaultStrengthForKind('custom_kind')).toBe(3)
    expect(defaultStrengthForKind('constructor')).toBe(3)
    expect(defaultStrengthForKind('toString')).toBe(3)
    expect(defaultStrengthForKind('knows')).toBe(2)

    expect(effectiveRelationshipStrength('friend', null)).toBe(4)
    expect(effectiveRelationshipStrength('friend', 5)).toBe(5)
    expect(formatRelationshipKindLabel('close_friend')).toBe('Close friend')
  })

  it('canonicalizes undirected endpoints, preserves directed order, and rejects self-loops', () => {
    expect(canonicalizeRelationshipEndpoints('p-b', 'p-a', 'undirected')).toEqual({
      fromPersonId: 'p-a',
      toPersonId: 'p-b',
    })
    expect(canonicalizeRelationshipEndpoints('p-a', 'p-b', 'undirected')).toEqual({
      fromPersonId: 'p-a',
      toPersonId: 'p-b',
    })
    expect(canonicalizeRelationshipEndpoints('p-b', 'p-a', 'directed')).toEqual({
      fromPersonId: 'p-b',
      toPersonId: 'p-a',
    })
    expect(() => canonicalizeRelationshipEndpoints('p-a', 'p-a', 'undirected')).toThrow(
      ValidationError,
    )
    expect(() => canonicalizeRelationshipEndpoints('p-a', 'p-a', 'directed')).toThrow(
      ValidationError,
    )
  })

  it('validates strength (1..5 integer) and confidence (0..1 finite)', () => {
    const valid = validateNewPersonRelationship({
      fromPersonId: 'p-2',
      toPersonId: 'p-1',
      kind: 'Close Friend',
      strength: 5,
      confidence: 0.9,
      notes: '  Met in college  ',
    })
    expect(valid).toMatchObject({
      fromPersonId: 'p-1',
      toPersonId: 'p-2',
      kind: 'close_friend',
      direction: 'undirected',
      strength: 5,
      confidence: 0.9,
      notes: 'Met in college',
    })

    expect(() =>
      validateNewPersonRelationship({ fromPersonId: 'a', toPersonId: 'b', kind: 'friend', strength: 0 }),
    ).toThrow(ValidationError)
    expect(() =>
      validateNewPersonRelationship({ fromPersonId: 'a', toPersonId: 'b', kind: 'friend', strength: 6 }),
    ).toThrow(ValidationError)
    expect(() =>
      validateNewPersonRelationship({
        fromPersonId: 'a',
        toPersonId: 'b',
        kind: 'friend',
        strength: 3.5,
      }),
    ).toThrow(ValidationError)
    expect(() =>
      validateNewPersonRelationship({
        fromPersonId: 'a',
        toPersonId: 'b',
        kind: 'friend',
        confidence: -0.1,
      }),
    ).toThrow(ValidationError)
    expect(() =>
      validateNewPersonRelationship({
        fromPersonId: 'a',
        toPersonId: 'b',
        kind: 'friend',
        confidence: 1.01,
      }),
    ).toThrow(ValidationError)

    expect(
      validatePersonRelationshipPatch({ kind: 'Reports To', strength: 4, notes: '   ' }),
    ).toEqual({
      kind: 'reports_to',
      strength: 4,
      notes: null,
    })
  })
})
