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
  /** Exclude counterparties that already have an explicit `person_relationships` row (default `false`). */
  excludeExplicit?: boolean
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
