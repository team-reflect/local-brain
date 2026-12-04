import {
  effectiveRelationshipStrength,
  formatRelationshipKindLabel,
  normalizeRelationshipKind,
} from './validators'

/**
 * Pure, deterministic relationship-intelligence math (Plan 05 step 9) and
 * pairwise tie-strength scoring for the friend graph and warm-intro engine.
 * No database, no model — just date helpers and transparent formulas that can
 * be unit-tested in isolation and reasoned about.
 */

/** Window (days) over which interaction frequency counts toward strength. */
export const STRENGTH_WINDOW_DAYS = 365

/** Broadcast interactions above this participant count are ignored for pairwise ties. */
export const MAX_TIE_INTERACTION_PARTICIPANTS = 20

const MS_PER_DAY = 86_400_000

/** Whole days from `fromIso` to `toIso` (negative if `toIso` is earlier). */
export function daysBetween(fromIso: string, toIso: string): number {
  return Math.floor((Date.parse(toIso) - Date.parse(fromIso)) / MS_PER_DAY)
}

/** `iso` shifted by `days`, as an ISO-8601 UTC timestamp. */
export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * MS_PER_DAY).toISOString()
}

export interface RelationshipSignals {
  /** Non-archived interactions with this person within the strength window. */
  recentInteractions: number
  /** Whole days since the most recent interaction, or null if there are none. */
  daysSinceLast: number | null
  /** Open (not done, not archived) tasks the person is linked to. */
  openTasks: number
  /** Optional active explicit relationship strength (1–5) from `person_relationships`. */
  explicitStrength?: number | null
}

/**
 * A 1–5 relationship strength derived purely from how often and how recently the
 * user interacts with a person plus how many open tasks they share, optionally
 * floored by an active explicit `person_relationships` strength. Transparent
 * and explainable, not learned:
 *
 * - frequency: +1 per recent interaction, capped at 5
 * - recency: +3 (≤30d) / +2 (≤90d) / +1 (≤180d) since the last interaction
 * - collaboration: +1 per shared open task, capped at 2
 *
 * The total buckets into 1–5. Returns `null` when there is no signal at all (no
 * interactions, no open tasks, and no explicit strength) so the read-only
 * projection does not invent a strength for a person we have no data about yet.
 */
export function relationshipStrength(signals: RelationshipSignals): number | null {
  const { recentInteractions, daysSinceLast, openTasks, explicitStrength } = signals
  const hasExplicit = explicitStrength !== undefined && explicitStrength !== null
  if (recentInteractions === 0 && openTasks === 0) {
    return hasExplicit ? explicitStrength : null
  }

  let score = Math.min(recentInteractions, 5)
  if (daysSinceLast !== null) {
    if (daysSinceLast <= 30) score += 3
    else if (daysSinceLast <= 90) score += 2
    else if (daysSinceLast <= 180) score += 1
  }
  score += Math.min(openTasks, 2)

  let computed: number
  if (score >= 8) computed = 5
  else if (score >= 6) computed = 4
  else if (score >= 4) computed = 3
  else if (score >= 2) computed = 2
  else computed = 1

  return hasExplicit ? Math.max(computed, explicitStrength) : computed
}

export interface PairwiseExplicitRelationshipSignal {
  kind: string
  strength?: number | null
  endedOn?: string | null
}

export interface PairwiseSharedInteractionSignal {
  /** Effective number of distinct participants (single-participant links to self count as 2). */
  participantCount: number
  /** Whole days between the interaction and `asOf`, or `null` if undated. */
  daysAgo: number | null
}

export type PairwiseSharedOrganizationRelation = 'both_current' | 'overlapping' | 'alumni'

export interface PairwiseSharedOrganizationSignal {
  name?: string | null
  relation: PairwiseSharedOrganizationRelation
}

export interface PairwiseSharedProjectSignal {
  name?: string | null
}

export interface PairwiseTieSignals {
  explicitRelationships?: readonly PairwiseExplicitRelationshipSignal[]
  sharedInteractions?: readonly PairwiseSharedInteractionSignal[]
  sharedOrganizations?: readonly PairwiseSharedOrganizationSignal[]
  sharedProjects?: readonly PairwiseSharedProjectSignal[]
  /** Optional 1–5 strength floor for `self <-> person` edges from `relationship_strengths`. */
  selfStrengthFloor?: number | null
}

export interface PairwiseTieScore {
  /** Normalized 0–100 pairwise tie score. */
  score: number
  /** Discrete 0–5 tie tier (`>=80 -> 5`, `>=60 -> 4`, `>=40 -> 3`, `>=20 -> 2`, `>0 -> 1`, `0 -> 0`). */
  strength: number
  /** Concise human-readable explanation of the strongest signals. */
  summary: string
  /** Ordered individual signal fragments composing `summary`. */
  reasons: string[]
}

/** Map a 0–100 tie or path score onto the 0–5 strength tier scale. */
export function tieStrengthTier(score: number): number {
  if (score >= 80) return 5
  if (score >= 60) return 4
  if (score >= 40) return 3
  if (score >= 20) return 2
  if (score > 0) return 1
  return 0
}

function interactionSizeWeight(participantCount: number): number {
  if (participantCount <= 2) return 1.0
  if (participantCount <= 4) return 0.65
  if (participantCount <= 8) return 0.3
  if (participantCount <= MAX_TIE_INTERACTION_PARTICIPANTS) return 0.08
  return 0
}

function interactionRecencyMultiplier(daysAgo: number | null): number {
  if (daysAgo === null) return 0.25
  if (daysAgo <= 30) return 1.0
  if (daysAgo <= 90) return 0.8
  if (daysAgo <= 180) return 0.6
  if (daysAgo <= 365) return 0.4
  return 0.25
}

function scoreExplicitRelationships(
  relationships: readonly PairwiseExplicitRelationshipSignal[],
): { points: number; reasons: string[] } {
  if (relationships.length === 0) return { points: 0, reasons: [] }

  const active: Array<{ kind: string; effective: number }> = []
  const ended: Array<{ kind: string; effective: number }> = []
  const distinctKinds = new Set<string>()

  for (const rel of relationships) {
    const normalizedKind = rel.kind.trim() ? normalizeRelationshipKind(rel.kind) : 'knows'
    distinctKinds.add(normalizedKind)
    const effective = effectiveRelationshipStrength(normalizedKind, rel.strength)
    const isEnded = rel.endedOn !== undefined && rel.endedOn !== null && rel.endedOn.trim() !== ''
    if (isEnded) {
      ended.push({ kind: normalizedKind, effective })
    } else {
      active.push({ kind: normalizedKind, effective })
    }
  }

  let basePoints = 0
  const reasons: string[] = []

  if (active.length > 0) {
    active.sort((a, b) => b.effective - a.effective || a.kind.localeCompare(b.kind))
    basePoints = active[0]!.effective * 18
    const topKinds = [...new Set(active.map((r) => r.kind))].slice(0, 2)
    reasons.push(...topKinds.map(formatRelationshipKindLabel))
  } else if (ended.length > 0) {
    ended.sort((a, b) => b.effective - a.effective || a.kind.localeCompare(b.kind))
    basePoints = Math.round(ended[0]!.effective * 12)
    const topKind = ended[0]!.kind
    reasons.push(`Former ${formatRelationshipKindLabel(topKind).toLowerCase()}`)
  }

  const multiKindBonus = distinctKinds.size >= 2 ? 5 : 0
  return { points: basePoints + multiKindBonus, reasons }
}

function scoreSharedInteractions(
  interactions: readonly PairwiseSharedInteractionSignal[],
): { points: number; reason: string | null } {
  let weighted = 0
  let totalCount = 0
  let oneOnOneCount = 0
  let smallGroupCount = 0

  for (const interaction of interactions) {
    const sizeWeight = interactionSizeWeight(interaction.participantCount)
    if (sizeWeight === 0) continue
    totalCount += 1
    if (interaction.participantCount <= 2) oneOnOneCount += 1
    if (interaction.participantCount <= 4) smallGroupCount += 1
    weighted += sizeWeight * interactionRecencyMultiplier(interaction.daysAgo)
  }

  if (totalCount === 0) return { points: 0, reason: null }

  const points = Math.min(70, Math.round(weighted * 18))
  let reason: string
  if (oneOnOneCount === totalCount) {
    reason = `${oneOnOneCount} 1:1 ${oneOnOneCount === 1 ? 'interaction' : 'interactions'}`
  } else if (smallGroupCount > 0) {
    reason = `${smallGroupCount} small-group ${smallGroupCount === 1 ? 'interaction' : 'interactions'}`
  } else {
    reason = `${totalCount} group ${totalCount === 1 ? 'interaction' : 'interactions'}`
  }
  return { points, reason }
}

function scoreSharedOrganizations(
  organizations: readonly PairwiseSharedOrganizationSignal[],
): { points: number; reasons: string[] } {
  if (organizations.length === 0) return { points: 0, reasons: [] }

  let rawPoints = 0
  const ranked: Array<{ points: number; text: string }> = []

  for (const org of organizations) {
    const cleanName = org.name?.trim() || null
    if (org.relation === 'both_current') {
      rawPoints += 30
      ranked.push({
        points: 30,
        text: cleanName ? `Both at ${cleanName}` : 'Same current organization',
      })
    } else if (org.relation === 'overlapping') {
      rawPoints += 18
      ranked.push({
        points: 18,
        text: cleanName ? `Worked together at ${cleanName}` : 'Shared past organization',
      })
    } else {
      rawPoints += 10
      ranked.push({
        points: 10,
        text: cleanName ? `Both alumni of ${cleanName}` : 'Shared alumni organization',
      })
    }
  }

  ranked.sort((a, b) => b.points - a.points || a.text.localeCompare(b.text))
  return {
    points: Math.min(40, rawPoints),
    reasons: ranked.slice(0, 2).map((item) => item.text),
  }
}

function scoreSharedProjects(
  projects: readonly PairwiseSharedProjectSignal[],
): { points: number; reason: string | null } {
  if (projects.length === 0) return { points: 0, reason: null }
  const points = Math.min(28, projects.length * 14)
  if (projects.length === 1) {
    const name = projects[0]?.name?.trim()
    return { points, reason: name ? `Shared project: ${name}` : '1 shared project' }
  }
  return { points, reason: `${projects.length} shared projects` }
}

/**
 * Pure deterministic 0–100 tie-strength scorer between any two people.
 * Combines explicit relationships, group-size-weighted & recency-decayed shared
 * interactions (ignoring >20-person broadcasts), shared organization tenures,
 * shared active projects, and an optional `selfStrengthFloor` for `self` edges.
 */
export function pairwiseTieStrength(signals: PairwiseTieSignals): PairwiseTieScore {
  const explicit = scoreExplicitRelationships(signals.explicitRelationships ?? [])
  const interactions = scoreSharedInteractions(signals.sharedInteractions ?? [])
  const organizations = scoreSharedOrganizations(signals.sharedOrganizations ?? [])
  const projects = scoreSharedProjects(signals.sharedProjects ?? [])

  const selfFloor =
    signals.selfStrengthFloor !== undefined &&
    signals.selfStrengthFloor !== null &&
    signals.selfStrengthFloor > 0
      ? signals.selfStrengthFloor * 18
      : 0

  const combined = explicit.points + interactions.points + organizations.points + projects.points
  const score = Math.min(100, Math.max(selfFloor, combined))
  const strength = tieStrengthTier(score)

  const reasons: string[] = [
    ...explicit.reasons,
    ...(interactions.reason ? [interactions.reason] : []),
    ...organizations.reasons,
    ...(projects.reason ? [projects.reason] : []),
  ]
  if (reasons.length === 0 && selfFloor > 0) {
    reasons.push(`Relationship strength ${signals.selfStrengthFloor}/5`)
  }

  return {
    score,
    strength,
    summary: reasons.join(' · '),
    reasons,
  }
}
