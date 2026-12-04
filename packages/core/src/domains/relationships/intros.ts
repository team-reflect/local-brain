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
import type {
  IntroPath,
  IntroPathHop,
  IntroPathOptions,
  IntroPathResult,
  IntroPersonRef,
  IntroTarget,
  IntroTargetAffiliation,
  PersonConnectionSummary,
  PersonConnectionsOptions,
} from './intro-types'

export type {
  IntroPath,
  IntroPathHop,
  IntroPathOptions,
  IntroPathResult,
  IntroPathTargetInfo,
  IntroPersonRef,
  IntroTarget,
  IntroTargetAffiliation,
  PersonConnectionSummary,
  PersonConnectionsOptions,
} from './intro-types'

const DEFAULT_INTRO_MAX_HOPS = 2
const DEFAULT_INTRO_LIMIT = 10
const DEFAULT_CONNECTIONS_LIMIT = 20
const CURRENT_AFFILIATION_WEIGHT = 1.0
const PAST_AFFILIATION_WEIGHT = 0.6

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

/**
 * Deterministic path score for 1-, 2-, or 3-hop paths with monotonic bottleneck
 * attenuation: every hop increase is nondecreasing in the final score while a
 * weak link still drags down the overall route.
 */
export function scoreIntroPath(
  hopScores: readonly number[],
  targetWeight = 1.0,
): number {
  if (hopScores.length === 1) {
    return Math.round(hopScores[0]! * targetWeight)
  }
  if (hopScores.length === 2) {
    const [h1, h2] = [hopScores[0]!, hopScores[1]!]
    const minScore = Math.min(h1, h2)
    if (minScore <= 0) return 0
    const blended = 0.65 * Math.sqrt(h1 * h2) + 0.35 * minScore
    return Math.round(0.85 * blended * targetWeight)
  }
  if (hopScores.length === 3) {
    const [h1, h2, h3] = [hopScores[0]!, hopScores[1]!, hopScores[2]!]
    const minScore = Math.min(h1, h2, h3)
    if (minScore <= 0) return 0
    const blended = 0.65 * Math.cbrt(h1 * h2 * h3) + 0.35 * minScore
    return Math.round(0.65 * blended * targetWeight)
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

interface RankedIntroCandidate {
  nodeIds: string[]
  nodeKey: string
  edges: PairwiseEdge[]
  targetPerson: GraphPersonRecord
  targetAffiliation: IntroTargetAffiliation | null
  hopCount: 1 | 2 | 3
  overallScore: number
}

function compareCandidates(a: RankedIntroCandidate, b: RankedIntroCandidate): number {
  return (
    b.overallScore - a.overallScore ||
    a.hopCount - b.hopCount ||
    a.nodeKey.localeCompare(b.nodeKey)
  )
}

class BoundedCandidateCollector {
  private readonly items: RankedIntroCandidate[] = []
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  /** Minimum score a 3-hop candidate must reach to be able to enter the bounded top-K set. */
  minScoreForThreeHop(): number {
    if (this.items.length < this.limit) return 1
    const worst = this.items[this.items.length - 1]!
    return worst.hopCount < 3 ? worst.overallScore + 1 : worst.overallScore
  }

  consider(
    nodeIds: string[],
    edges: PairwiseEdge[],
    targetPerson: GraphPersonRecord,
    targetAffiliation: IntroTargetAffiliation | null,
    overallScore: number,
  ): void {
    if (overallScore <= 0) return
    const hopCount = edges.length as 1 | 2 | 3
    if (this.items.length >= this.limit) {
      const worst = this.items[this.items.length - 1]!
      if (
        overallScore < worst.overallScore ||
        (overallScore === worst.overallScore && hopCount > worst.hopCount)
      ) {
        return
      }
    }
    const candidate: RankedIntroCandidate = {
      nodeIds,
      nodeKey: nodeIds.join('\u0000'),
      edges,
      targetPerson,
      targetAffiliation,
      hopCount,
      overallScore,
    }
    if (this.items.length >= this.limit && compareCandidates(candidate, this.items[this.items.length - 1]!) >= 0) {
      return
    }
    // Insert into sorted position and trim to `limit`.
    let idx = this.items.length
    while (idx > 0 && compareCandidates(candidate, this.items[idx - 1]!) < 0) {
      idx -= 1
    }
    this.items.splice(idx, 0, candidate)
    if (this.items.length > this.limit) {
      this.items.pop()
    }
  }

  materialize(graph: FriendGraph): IntroPath[] {
    return this.items.map((candidate) => {
      const targetRef = toPersonRef(candidate.targetPerson)
      const hops = candidate.edges.map((edge, index) =>
        buildHop(graph, candidate.nodeIds[index]!, candidate.nodeIds[index + 1]!, edge),
      )
      const connectors = candidate.nodeIds
        .slice(1, -1)
        .map((id) => graph.peopleById.get(id))
        .filter((person): person is GraphPersonRecord => person !== undefined)
        .map(toPersonRef)
      return {
        hops,
        nodeIds: candidate.nodeIds,
        connectors,
        targetPerson: targetRef,
        targetAffiliation: candidate.targetAffiliation,
        hopCount: candidate.hopCount,
        overallScore: candidate.overallScore,
        strength: Math.max(1, tieStrengthTier(candidate.overallScore)),
        isDirect: candidate.hopCount === 1,
        summary: summarizePath(hops, targetRef, candidate.targetAffiliation),
      }
    })
  }
}

function collectPathsToTargetPerson(
  graph: FriendGraph,
  selfId: string,
  targetPerson: GraphPersonRecord,
  targetAffiliation: IntroTargetAffiliation | null,
  maxHops: 1 | 2 | 3,
  collector: BoundedCandidateCollector,
): void {
  const targetId = targetPerson.id
  if (targetId === selfId) return

  const targetWeight = targetAffiliation?.weight ?? 1.0

  // 1-hop direct tie
  const directEdge = graph.edgesByPair.get(pairKey(selfId, targetId))
  if (directEdge) {
    collector.consider(
      [selfId, targetId],
      [directEdge],
      targetPerson,
      targetAffiliation,
      scoreIntroPath([directEdge.score], targetWeight),
    )
  }

  const selfNeighbors = graph.adjacency.get(selfId) ?? []

  // 2-hop warm intros: self -> m1 -> target
  if (maxHops >= 2) {
    for (const first of selfNeighbors) {
      const m1 = first.otherPersonId
      if (m1 === targetId) continue
      const secondEdge = graph.edgesByPair.get(pairKey(m1, targetId))
      if (!secondEdge) continue
      collector.consider(
        [selfId, m1, targetId],
        [first.edge, secondEdge],
        targetPerson,
        targetAffiliation,
        scoreIntroPath([first.edge.score, secondEdge.score], targetWeight),
      )
    }
  }

  // 3-hop extended intros: exact branch-and-bound pruning using sorted neighbor
  // scores and monotonic `scoreIntroPath` so no optimal path is ever dropped.
  if (maxHops >= 3) {
    const targetNeighborEdges = graph.adjacency.get(targetId) ?? []
    const targetNeighborMap = new Map<string, PairwiseEdge>()
    let maxH3 = 0
    for (const neighbor of targetNeighborEdges) {
      if (neighbor.otherPersonId !== selfId) {
        targetNeighborMap.set(neighbor.otherPersonId, neighbor.edge)
        if (neighbor.edge.score > maxH3) maxH3 = neighbor.edge.score
      }
    }
    if (maxH3 > 0) {
      for (const first of selfNeighbors) {
        const m1 = first.otherPersonId
        if (m1 === targetId) continue
        if (scoreIntroPath([first.edge.score, 100, maxH3], targetWeight) < collector.minScoreForThreeHop()) {
          break
        }
        const m1Neighbors = graph.adjacency.get(m1) ?? []
        for (const second of m1Neighbors) {
          const m2 = second.otherPersonId
          if (m2 === selfId || m2 === m1 || m2 === targetId) continue
          if (
            scoreIntroPath([first.edge.score, second.edge.score, maxH3], targetWeight) <
            collector.minScoreForThreeHop()
          ) {
            break
          }
          const thirdEdge = targetNeighborMap.get(m2)
          if (!thirdEdge) continue
          collector.consider(
            [selfId, m1, m2, targetId],
            [first.edge, second.edge, thirdEdge],
            targetPerson,
            targetAffiliation,
            scoreIntroPath([first.edge.score, second.edge.score, thirdEdge.score], targetWeight),
          )
        }
      }
    }
  }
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
  const rawMaxHops =
    options.maxHops !== undefined && Number.isFinite(options.maxHops)
      ? Math.trunc(options.maxHops)
      : DEFAULT_INTRO_MAX_HOPS
  const maxHops = Math.max(1, Math.min(3, rawMaxHops)) as 1 | 2 | 3
  const rawLimit =
    options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.trunc(options.limit)
      : DEFAULT_INTRO_LIMIT
  const limit = Math.max(1, rawLimit)
  const asOf = options.asOf ?? nowIso()

  const focusPersonIds = target.kind === 'person' ? new Set([target.id]) : undefined
  const graph = await buildFriendGraph(asOf, focusPersonIds)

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

    const collector = new BoundedCandidateCollector(limit)
    collectPathsToTargetPerson(graph, graph.selfId, person, null, maxHops, collector)
    return {
      selfId: graph.selfId,
      target: { kind: 'person', id: person.id, name: person.fullName, found: true },
      paths: collector.materialize(graph),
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

  const collector = new BoundedCandidateCollector(limit)
  for (const [personId, tenures] of affiliatedPeople) {
    if (personId === graph.selfId) continue
    const person = graph.peopleById.get(personId)
    if (!person) continue
    const affiliation = pickBestTargetAffiliation(tenures)
    collectPathsToTargetPerson(graph, graph.selfId, person, affiliation, maxHops, collector)
  }

  return {
    selfId: graph.selfId,
    target: { kind: 'organization', id: org.id, name: org.name, found: true },
    paths: collector.materialize(graph),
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
  const rawLimit =
    options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.trunc(options.limit)
      : DEFAULT_CONNECTIONS_LIMIT
  const limit = Math.max(1, rawLimit)
  const asOf = options.asOf ?? nowIso()
  const includeSelf = options.includeSelf ?? false
  const excludeExplicit = options.excludeExplicit ?? false

  const graph = await buildFriendGraph(asOf, new Set([personId]))
  if (!graph.peopleById.has(personId)) return []

  const neighbors = graph.adjacency.get(personId) ?? []
  const summaries: PersonConnectionSummary[] = []

  for (const neighbor of neighbors) {
    if (excludeExplicit && neighbor.edge.explicitKinds.length > 0) continue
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
