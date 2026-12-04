import { nowIso } from '../../db/time'
import {
  buildFriendGraph,
  pairKey,
  type FriendGraph,
  type GraphPersonRecord,
  type PairwiseEdge,
  type PersonOrgTenure,
} from './friend-graph'
import { tieStrengthTier } from './strength'

const DEFAULT_INTRO_MAX_HOPS = 2
const DEFAULT_INTRO_LIMIT = 10
const DEFAULT_CONNECTIONS_LIMIT = 20
const MAX_THREE_HOP_NEIGHBORS = 30
const CURRENT_AFFILIATION_WEIGHT = 1.0
const PAST_AFFILIATION_WEIGHT = 0.6

export interface IntroTarget {
  kind: 'person' | 'organization'
  id: string
}

export interface IntroPathOptions {
  /** Maximum hops from `self` (`1` = direct, `2` = mutual connector, `3` = extended). Default `2`. */
  maxHops?: 1 | 2 | 3
  /** Maximum ranked paths to return. Default `10`. */
  limit?: number
  /** Reference ISO timestamp for interaction recency and past-event cutoff. */
  asOf?: string
}

export interface IntroPersonRef {
  id: string
  name: string
  headline: string | null
  relationshipStrength: number | null
}

export interface IntroTargetAffiliation {
  organizationId: string
  organizationName: string
  title: string | null
  role: string | null
  isCurrent: boolean
  weight: number
}

export interface IntroPathHop {
  fromPersonId: string
  toPersonId: string
  fromName: string
  toName: string
  score: number
  strength: number
  summary: string
  explicitKinds: string[]
  sharedInteractionCount: number
  smallGroupInteractionCount: number
  latestInteractionId: string | null
  latestInteractionTitle: string | null
  sharedOrganizations: string[]
  sharedProjects: string[]
}

export interface IntroPath {
  hops: IntroPathHop[]
  nodeIds: string[]
  connectors: IntroPersonRef[]
  targetPerson: IntroPersonRef
  targetAffiliation: IntroTargetAffiliation | null
  hopCount: 1 | 2 | 3
  overallScore: number
  strength: number
  isDirect: boolean
  summary: string
}

export interface IntroPathTargetInfo {
  kind: 'person' | 'organization'
  id: string
  name: string | null
  found: boolean
}

export interface IntroPathResult {
  selfId: string | null
  target: IntroPathTargetInfo
  paths: IntroPath[]
}

export interface PersonConnectionsOptions {
  /** Maximum connections to return. Default `20`. */
  limit?: number
  /** Reference ISO timestamp for interaction recency and past-event cutoff. */
  asOf?: string
  /** Include the user's own `self` row as a connection (default `false`). */
  includeSelf?: boolean
}

export interface PersonConnectionSummary {
  personId: string
  name: string
  headline: string | null
  relationshipStrength: number | null
  score: number
  strength: number
  summary: string
  explicitKinds: string[]
  sharedInteractionCount: number
  smallGroupInteractionCount: number
  latestInteractionId: string | null
  latestInteractionTitle: string | null
  sharedOrganizations: string[]
  sharedProjects: string[]
  isSelf: boolean
  isMutualWithSelf: boolean
  selfTieScore: number | null
}

function toPersonRef(person: GraphPersonRecord): IntroPersonRef {
  return {
    id: person.id,
    name: person.fullName,
    headline: person.headline,
    relationshipStrength: person.relationshipStrength,
  }
}

function buildHop(
  graph: FriendGraph,
  fromPersonId: string,
  toPersonId: string,
  edge: PairwiseEdge,
): IntroPathHop {
  const fromName = graph.peopleById.get(fromPersonId)?.fullName ?? fromPersonId
  const toName = graph.peopleById.get(toPersonId)?.fullName ?? toPersonId
  return {
    fromPersonId,
    toPersonId,
    fromName,
    toName,
    score: edge.score,
    strength: edge.strength,
    summary: edge.summary,
    explicitKinds: [...edge.explicitKinds],
    sharedInteractionCount: edge.sharedInteractionCount,
    smallGroupInteractionCount: edge.smallGroupInteractionCount,
    latestInteractionId: edge.latestInteractionId,
    latestInteractionTitle: edge.latestInteractionTitle,
    sharedOrganizations: [...edge.sharedOrganizations],
    sharedProjects: [...edge.sharedProjects],
  }
}

/** Deterministic path score for 1-, 2-, or 3-hop paths with bottleneck attenuation. */
export function scoreIntroPath(
  hopScores: readonly number[],
  targetWeight = 1.0,
): number {
  if (hopScores.length === 1) {
    return Math.round(hopScores[0]! * targetWeight)
  }
  if (hopScores.length === 2) {
    const [h1, h2] = [hopScores[0]!, hopScores[1]!]
    const maxScore = Math.max(h1, h2)
    if (maxScore <= 0) return 0
    const balance = 0.5 + 0.5 * (Math.min(h1, h2) / maxScore)
    return Math.round(0.85 * Math.sqrt(h1 * h2) * balance * targetWeight)
  }
  if (hopScores.length === 3) {
    const [h1, h2, h3] = [hopScores[0]!, hopScores[1]!, hopScores[2]!]
    const maxScore = Math.max(h1, h2, h3)
    if (maxScore <= 0) return 0
    const balance = 0.5 + 0.5 * (Math.min(h1, h2, h3) / maxScore)
    return Math.round(0.65 * Math.cbrt(h1 * h2 * h3) * balance * targetWeight)
  }
  return 0
}

function summarizePath(
  hops: readonly IntroPathHop[],
  targetPerson: IntroPersonRef,
  targetAffiliation: IntroTargetAffiliation | null,
): string {
  const roleSuffix = targetAffiliation
    ? targetAffiliation.title
      ? ` (${targetAffiliation.title} at ${targetAffiliation.organizationName}${targetAffiliation.isCurrent ? '' : ', former'})`
      : ` (${targetAffiliation.isCurrent ? 'at' : 'former'} ${targetAffiliation.organizationName})`
    : ''

  if (hops.length === 1) {
    const hopSummary = hops[0]?.summary
    return hopSummary
      ? `Direct connection with ${targetPerson.name}${roleSuffix} (${hopSummary})`
      : `Direct connection with ${targetPerson.name}${roleSuffix}`
  }

  const connectorChain = hops
    .slice(0, -1)
    .map((hop) => hop.toName)
    .join(' → ')
  return `Via ${connectorChain} → ${targetPerson.name}${roleSuffix}`
}

function pickBestTargetAffiliation(tenures: readonly PersonOrgTenure[]): IntroTargetAffiliation {
  const sorted = [...tenures].sort((a, b) => {
    const currentDiff = Number(b.isCurrent) - Number(a.isCurrent)
    if (currentDiff !== 0) return currentDiff
    const primaryDiff = Number(b.isPrimary) - Number(a.isPrimary)
    if (primaryDiff !== 0) return primaryDiff
    return (b.startedOn ?? '').localeCompare(a.startedOn ?? '')
  })
  const best = sorted[0]!
  return {
    organizationId: best.organizationId,
    organizationName: best.organizationName,
    title: best.title,
    role: best.role,
    isCurrent: best.isCurrent,
    weight: best.isCurrent ? CURRENT_AFFILIATION_WEIGHT : PAST_AFFILIATION_WEIGHT,
  }
}

function collectPathsToTargetPerson(
  graph: FriendGraph,
  selfId: string,
  targetPerson: GraphPersonRecord,
  targetAffiliation: IntroTargetAffiliation | null,
  maxHops: 1 | 2 | 3,
): IntroPath[] {
  const targetId = targetPerson.id
  if (targetId === selfId) return []

  const targetWeight = targetAffiliation?.weight ?? 1.0
  const targetRef = toPersonRef(targetPerson)
  const paths: IntroPath[] = []

  const emitPath = (nodeIds: string[], edges: PairwiseEdge[]): void => {
    const overallScore = scoreIntroPath(
      edges.map((edge) => edge.score),
      targetWeight,
    )
    if (overallScore <= 0) return

    const hops = edges.map((edge, index) =>
      buildHop(graph, nodeIds[index]!, nodeIds[index + 1]!, edge),
    )
    const connectors = nodeIds
      .slice(1, -1)
      .map((id) => graph.peopleById.get(id))
      .filter((person): person is GraphPersonRecord => person !== undefined)
      .map(toPersonRef)

    const hopCount = hops.length as 1 | 2 | 3
    paths.push({
      hops,
      nodeIds,
      connectors,
      targetPerson: targetRef,
      targetAffiliation,
      hopCount,
      overallScore,
      strength: Math.max(1, tieStrengthTier(overallScore)),
      isDirect: hopCount === 1,
      summary: summarizePath(hops, targetRef, targetAffiliation),
    })
  }

  // 1-hop direct tie
  const directEdge = graph.edgesByPair.get(pairKey(selfId, targetId))
  if (directEdge) {
    emitPath([selfId, targetId], [directEdge])
  }

  const selfNeighbors = graph.adjacency.get(selfId) ?? []

  // 2-hop warm intros: self -> m1 -> target
  if (maxHops >= 2) {
    for (const first of selfNeighbors) {
      const m1 = first.otherPersonId
      if (m1 === targetId) continue
      const secondEdge = graph.edgesByPair.get(pairKey(m1, targetId))
      if (!secondEdge) continue
      emitPath([selfId, m1, targetId], [first.edge, secondEdge])
    }
  }

  // 3-hop extended intros (pruned to top 30 neighbors at each expansion)
  if (maxHops >= 3) {
    const firstCandidates = selfNeighbors.slice(0, MAX_THREE_HOP_NEIGHBORS)
    for (const first of firstCandidates) {
      const m1 = first.otherPersonId
      if (m1 === targetId) continue
      const secondCandidates = (graph.adjacency.get(m1) ?? []).slice(0, MAX_THREE_HOP_NEIGHBORS)
      for (const second of secondCandidates) {
        const m2 = second.otherPersonId
        if (m2 === selfId || m2 === m1 || m2 === targetId) continue
        const thirdEdge = graph.edgesByPair.get(pairKey(m2, targetId))
        if (!thirdEdge) continue
        emitPath([selfId, m1, m2, targetId], [first.edge, second.edge, thirdEdge])
      }
    }
  }

  return paths
}

/**
 * Find ranked direct and multi-hop warm-intro paths from the user (`self`) to a
 * target person or organization across explicit relationships, shared
 * interactions, shared organizations, and shared active projects.
 */
export async function findIntroPaths(
  target: IntroTarget,
  options: IntroPathOptions = {},
): Promise<IntroPathResult> {
  const maxHops = Math.max(
    1,
    Math.min(3, Math.trunc(options.maxHops ?? DEFAULT_INTRO_MAX_HOPS)),
  ) as 1 | 2 | 3
  const limit = Math.max(1, Math.trunc(options.limit ?? DEFAULT_INTRO_LIMIT))
  const asOf = options.asOf ?? nowIso()

  const graph = await buildFriendGraph(asOf)

  if (target.kind === 'person') {
    const person = graph.peopleById.get(target.id)
    if (!person) {
      return {
        selfId: graph.selfId,
        target: { kind: 'person', id: target.id, name: null, found: false },
        paths: [],
      }
    }
    if (graph.selfId === null || target.id === graph.selfId) {
      return {
        selfId: graph.selfId,
        target: { kind: 'person', id: person.id, name: person.fullName, found: true },
        paths: [],
      }
    }

    const paths = collectPathsToTargetPerson(graph, graph.selfId, person, null, maxHops)
    paths.sort(
      (a, b) =>
        b.overallScore - a.overallScore ||
        a.hopCount - b.hopCount ||
        a.nodeIds.join('\u0000').localeCompare(b.nodeIds.join('\u0000')),
    )
    return {
      selfId: graph.selfId,
      target: { kind: 'person', id: person.id, name: person.fullName, found: true },
      paths: paths.slice(0, limit),
    }
  }

  const org = graph.organizationsById.get(target.id)
  if (!org) {
    return {
      selfId: graph.selfId,
      target: { kind: 'organization', id: target.id, name: null, found: false },
      paths: [],
    }
  }
  if (graph.selfId === null) {
    return {
      selfId: null,
      target: { kind: 'organization', id: org.id, name: org.name, found: true },
      paths: [],
    }
  }

  const affiliatedPeople = graph.affiliationsByOrg.get(org.id)
  if (!affiliatedPeople || affiliatedPeople.size === 0) {
    return {
      selfId: graph.selfId,
      target: { kind: 'organization', id: org.id, name: org.name, found: true },
      paths: [],
    }
  }

  const allPaths: IntroPath[] = []
  for (const [personId, tenures] of affiliatedPeople) {
    if (personId === graph.selfId) continue
    const person = graph.peopleById.get(personId)
    if (!person) continue
    const affiliation = pickBestTargetAffiliation(tenures)
    allPaths.push(
      ...collectPathsToTargetPerson(graph, graph.selfId, person, affiliation, maxHops),
    )
  }

  allPaths.sort(
    (a, b) =>
      b.overallScore - a.overallScore ||
      a.hopCount - b.hopCount ||
      a.nodeIds.join('\u0000').localeCompare(b.nodeIds.join('\u0000')),
  )

  return {
    selfId: graph.selfId,
    target: { kind: 'organization', id: org.id, name: org.name, found: true },
    paths: allPaths.slice(0, limit),
  }
}

/**
 * List the strongest pairwise connections for a given person, with mutual-connection
 * metadata relative to `self`. Excludes `self` by default (`includeSelf: false`).
 */
export async function getPersonConnections(
  personId: string,
  options: PersonConnectionsOptions = {},
): Promise<PersonConnectionSummary[]> {
  const limit = Math.max(1, Math.trunc(options.limit ?? DEFAULT_CONNECTIONS_LIMIT))
  const asOf = options.asOf ?? nowIso()
  const includeSelf = options.includeSelf ?? false

  const graph = await buildFriendGraph(asOf)
  if (!graph.peopleById.has(personId)) return []

  const neighbors = graph.adjacency.get(personId) ?? []
  const summaries: PersonConnectionSummary[] = []

  for (const neighbor of neighbors) {
    const other = graph.peopleById.get(neighbor.otherPersonId)
    if (!other) continue
    if (!includeSelf && other.isSelf) continue

    const selfEdge =
      graph.selfId !== null && !other.isSelf
        ? graph.edgesByPair.get(pairKey(graph.selfId, other.id))
        : undefined
    const selfTieScore = selfEdge ? selfEdge.score : null

    summaries.push({
      personId: other.id,
      name: other.fullName,
      headline: other.headline,
      relationshipStrength: other.relationshipStrength,
      score: neighbor.edge.score,
      strength: neighbor.edge.strength,
      summary: neighbor.edge.summary,
      explicitKinds: [...neighbor.edge.explicitKinds],
      sharedInteractionCount: neighbor.edge.sharedInteractionCount,
      smallGroupInteractionCount: neighbor.edge.smallGroupInteractionCount,
      latestInteractionId: neighbor.edge.latestInteractionId,
      latestInteractionTitle: neighbor.edge.latestInteractionTitle,
      sharedOrganizations: [...neighbor.edge.sharedOrganizations],
      sharedProjects: [...neighbor.edge.sharedProjects],
      isSelf: other.isSelf,
      isMutualWithSelf: selfTieScore !== null,
      selfTieScore,
    })
  }

  summaries.sort(
    (a, b) =>
      b.score - a.score ||
      (b.selfTieScore ?? -1) - (a.selfTieScore ?? -1) ||
      a.name.localeCompare(b.name),
  )

  return summaries.slice(0, limit)
}
