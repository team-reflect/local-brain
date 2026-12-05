import type { FriendGraph, GraphPersonRecord, PairwiseEdge } from './friend-graph'
import type { IntroPath, IntroPathHop, IntroPersonRef, IntroTargetAffiliation } from './intro-types'
import { tieStrengthTier } from './strength'

export interface RankedIntroCandidate {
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

/** Bounded top-K collector for warm-intro candidate routes with exact branch-and-bound threshold queries. */
export class BoundedCandidateCollector {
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
    let idx = this.items.length
    while (idx > 0 && compareCandidates(candidate, this.items[idx - 1]!) < 0) {
      idx -= 1
    }
    this.items.splice(idx, 0, candidate)
    if (this.items.length > this.limit) {
      this.items.pop()
    }
  }

  best(): RankedIntroCandidate | undefined {
    return this.items[0]
  }

  considerCandidate(candidate: RankedIntroCandidate): void {
    this.consider(
      candidate.nodeIds,
      candidate.edges,
      candidate.targetPerson,
      candidate.targetAffiliation,
      candidate.overallScore,
    )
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
