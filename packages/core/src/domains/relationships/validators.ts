import { trimToNull } from '../../text/normalize'
import { requireText, ValidationError } from '../../validation'

/** Canonical person-to-person relationship kinds. Custom snake_case kinds are also allowed. */
export const CANONICAL_RELATIONSHIP_KINDS = [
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
] as const

export type CanonicalRelationshipKind = (typeof CANONICAL_RELATIONSHIP_KINDS)[number]

/** Relationship kinds whose natural semantics are directed (`from -> to`). */
export const DIRECTED_RELATIONSHIP_KINDS = [
  'introduced_by',
  'reports_to',
  'mentor',
  'advisor',
  'investor',
] as const

export type DirectedRelationshipKind = (typeof DIRECTED_RELATIONSHIP_KINDS)[number]

export type RelationshipDirection = 'undirected' | 'directed'

export type RelationshipRole = 'outgoing' | 'incoming' | 'mutual'

const DIRECTED_KIND_SET: ReadonlySet<string> = new Set(DIRECTED_RELATIONSHIP_KINDS)

const DEFAULT_STRENGTH_BY_KIND: ReadonlyMap<string, number> = new Map([
  ['spouse', 5],
  ['partner', 5],
  ['family', 5],
  ['close_friend', 5],
  ['cofounder', 4],
  ['friend', 4],
  ['colleague', 3],
  ['classmate', 3],
  ['neighbor', 3],
  ['advisor', 3],
  ['investor', 3],
  ['mentor', 3],
  ['reports_to', 3],
  ['introduced_by', 3],
  ['knows', 2],
])

const DEFAULT_FALLBACK_STRENGTH = 3

function toSnakeCase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/**
 * Normalize a relationship kind into lowercase `snake_case`.
 * Throws {@link ValidationError} if the normalized value is blank.
 */
export function normalizeRelationshipKind(kind: string): string {
  const normalized = toSnakeCase(kind)
  if (normalized.length === 0) {
    throw new ValidationError('relationship kind is required')
  }
  return normalized
}

/** Default edge direction for a relationship kind (`directed` for asymmetric roles, else `undirected`). */
export function defaultDirectionForKind(kind: string): RelationshipDirection {
  const normalized = toSnakeCase(kind)
  return DIRECTED_KIND_SET.has(normalized) ? 'directed' : 'undirected'
}

/** Default 1–5 closeness strength implied by a relationship kind when no explicit strength is stored. */
export function defaultStrengthForKind(kind: string): number {
  const normalized = toSnakeCase(kind)
  return DEFAULT_STRENGTH_BY_KIND.get(normalized) ?? DEFAULT_FALLBACK_STRENGTH
}

/** Resolve explicit strength (1–5) or fall back to the kind's default strength. */
export function effectiveRelationshipStrength(
  kind: string,
  strength: number | null | undefined,
): number {
  return strength ?? defaultStrengthForKind(kind)
}

/** Human-readable label for a snake_case relationship kind (e.g. `close_friend` -> `Close friend`). */
export function formatRelationshipKindLabel(kind: string): string {
  const normalized = toSnakeCase(kind)
  if (!normalized) return 'Connection'
  const words = normalized.split('_')
  const first = words[0] ?? ''
  return [first.charAt(0).toUpperCase() + first.slice(1), ...words.slice(1)].join(' ')
}

/** Validate a direction field if supplied. */
export function validateRelationshipDirection(direction: string): RelationshipDirection {
  if (direction === 'undirected' || direction === 'directed') return direction
  throw new ValidationError("direction must be 'undirected' or 'directed'")
}

/** Validate an optional 1–5 integer strength value. */
export function validateRelationshipStrength(strength: number | null | undefined): number | null {
  if (strength === undefined || strength === null) return null
  if (!Number.isInteger(strength) || strength < 1 || strength > 5) {
    throw new ValidationError('strength must be an integer between 1 and 5')
  }
  return strength
}

/** Validate an optional 0–1 confidence score. */
export function validateRelationshipConfidence(
  confidence: number | null | undefined,
): number | null {
  if (confidence === undefined || confidence === null) return null
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new ValidationError('confidence must be a number between 0 and 1')
  }
  return confidence
}

/**
 * Canonicalize endpoints: reject self-loops, and order undirected pairs so
 * `fromPersonId < toPersonId` to prevent `(A, B, kind)` / `(B, A, kind)` duplicates.
 */
export function canonicalizeRelationshipEndpoints(
  fromPersonId: string,
  toPersonId: string,
  direction: RelationshipDirection,
): { fromPersonId: string; toPersonId: string } {
  const from = requireText('fromPersonId', fromPersonId)
  const to = requireText('toPersonId', toPersonId)
  if (from === to) {
    throw new ValidationError('a person cannot have a relationship with themselves')
  }
  if (direction === 'undirected' && from > to) {
    return { fromPersonId: to, toPersonId: from }
  }
  return { fromPersonId: from, toPersonId: to }
}

export interface NewPersonRelationship {
  fromPersonId: string
  toPersonId: string
  kind: string
  direction?: RelationshipDirection
  strength?: number | null
  confidence?: number | null
  startedOn?: string | null
  endedOn?: string | null
  notes?: string | null
  evidenceRefId?: string | null
  sourceId?: string | null
}

export interface ValidatedPersonRelationship {
  fromPersonId: string
  toPersonId: string
  kind: string
  direction: RelationshipDirection
  strength: number | null
  confidence: number | null
  startedOn: string | null
  endedOn: string | null
  notes: string | null
  evidenceRefId: string | null
  sourceId: string | null
}

export interface PersonRelationshipPatch {
  kind?: string
  direction?: RelationshipDirection
  strength?: number | null
  confidence?: number | null
  startedOn?: string | null
  endedOn?: string | null
  notes?: string | null
  evidenceRefId?: string | null
  sourceId?: string | null
}

export interface ValidatedPersonRelationshipPatch {
  kind?: string
  direction?: RelationshipDirection
  strength?: number | null
  confidence?: number | null
  startedOn?: string | null
  endedOn?: string | null
  notes?: string | null
  evidenceRefId?: string | null
  sourceId?: string | null
}

/** Normalize and validate an upsert payload for `person_relationships`. */
export function validateNewPersonRelationship(
  input: NewPersonRelationship,
): ValidatedPersonRelationship {
  const kind = normalizeRelationshipKind(input.kind)
  const direction =
    input.direction !== undefined
      ? validateRelationshipDirection(input.direction)
      : defaultDirectionForKind(kind)
  const { fromPersonId, toPersonId } = canonicalizeRelationshipEndpoints(
    input.fromPersonId,
    input.toPersonId,
    direction,
  )

  return {
    fromPersonId,
    toPersonId,
    kind,
    direction,
    strength: validateRelationshipStrength(input.strength),
    confidence: validateRelationshipConfidence(input.confidence),
    startedOn: trimToNull(input.startedOn),
    endedOn: trimToNull(input.endedOn),
    notes: trimToNull(input.notes),
    evidenceRefId: trimToNull(input.evidenceRefId),
    sourceId: trimToNull(input.sourceId),
  }
}

/** Normalize and validate a partial update payload for `person_relationships`. */
export function validatePersonRelationshipPatch(
  patch: PersonRelationshipPatch,
): ValidatedPersonRelationshipPatch {
  const clean: ValidatedPersonRelationshipPatch = {}
  if (patch.kind !== undefined) {
    clean.kind = normalizeRelationshipKind(patch.kind)
  }
  if (patch.direction !== undefined) {
    clean.direction = validateRelationshipDirection(patch.direction)
  }
  if (patch.strength !== undefined) {
    clean.strength = validateRelationshipStrength(patch.strength)
  }
  if (patch.confidence !== undefined) {
    clean.confidence = validateRelationshipConfidence(patch.confidence)
  }
  if (patch.startedOn !== undefined) {
    clean.startedOn = trimToNull(patch.startedOn)
  }
  if (patch.endedOn !== undefined) {
    clean.endedOn = trimToNull(patch.endedOn)
  }
  if (patch.notes !== undefined) {
    clean.notes = trimToNull(patch.notes)
  }
  if (patch.evidenceRefId !== undefined) {
    clean.evidenceRefId = trimToNull(patch.evidenceRefId)
  }
  if (patch.sourceId !== undefined) {
    clean.sourceId = trimToNull(patch.sourceId)
  }
  return clean
}
