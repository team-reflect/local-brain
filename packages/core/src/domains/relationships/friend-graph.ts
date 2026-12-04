import { db } from '../../db/client'
import { nowIso } from '../../db/time'
import {
  daysBetween,
  MAX_TIE_INTERACTION_PARTICIPANTS,
  pairwiseTieStrength,
  type PairwiseExplicitRelationshipSignal,
  type PairwiseSharedInteractionSignal,
  type PairwiseSharedOrganizationRelation,
  type PairwiseSharedOrganizationSignal,
  type PairwiseSharedProjectSignal,
} from './strength'
import { effectiveRelationshipStrength, normalizeRelationshipKind } from './validators'

export interface GraphPersonRecord {
  id: string
  fullName: string
  headline: string | null
  isSelf: boolean
  currentTitle: string | null
  currentOrganizationId: string | null
  relationshipStrength: number | null
}

export interface PersonOrgTenure {
  organizationId: string
  organizationName: string
  title: string | null
  role: string | null
  startedOn: string | null
  endedOn: string | null
  isCurrent: boolean
  isPrimary: boolean
}

export interface PairwiseEdge {
  personA: string
  personB: string
  score: number
  strength: number
  summary: string
  reasons: string[]
  explicitKinds: string[]
  sharedInteractionCount: number
  smallGroupInteractionCount: number
  latestInteractionId: string | null
  latestInteractionTitle: string | null
  sharedOrganizations: string[]
  sharedProjects: string[]
}

export interface NeighborEdge {
  otherPersonId: string
  edge: PairwiseEdge
}

export interface FriendGraph {
  asOf: string
  selfId: string | null
  peopleById: Map<string, GraphPersonRecord>
  organizationsById: Map<string, { id: string; name: string }>
  affiliationsByOrg: Map<string, Map<string, PersonOrgTenure[]>>
  /** Sorted descending by `edge.score` then `otherPersonId` ascending. */
  adjacency: Map<string, NeighborEdge[]>
  /** Fast O(1) edge lookup keyed by `pairKey(a, b)`. */
  edgesByPair: Map<string, PairwiseEdge>
}

interface PairAccumulator {
  personA: string
  personB: string
  explicitRelationships: PairwiseExplicitRelationshipSignal[]
  explicitKindMeta: Map<string, { isActive: boolean; effective: number }>
  sharedInteractions: PairwiseSharedInteractionSignal[]
  sharedInteractionCount: number
  smallGroupInteractionCount: number
  latestInteractionId: string | null
  latestInteractionTitle: string | null
  latestInteractionOccurredAt: string | null
  sharedOrganizations: PairwiseSharedOrganizationSignal[]
  sharedOrganizationNames: string[]
  sharedProjects: PairwiseSharedProjectSignal[]
  sharedProjectNames: string[]
}

export function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`
}

function getOrCreatePair(map: Map<string, PairAccumulator>, a: string, b: string): PairAccumulator {
  const [personA, personB] = a < b ? [a, b] : [b, a]
  const key = `${personA}\u0000${personB}`
  let acc = map.get(key)
  if (!acc) {
    acc = {
      personA,
      personB,
      explicitRelationships: [],
      explicitKindMeta: new Map(),
      sharedInteractions: [],
      sharedInteractionCount: 0,
      smallGroupInteractionCount: 0,
      latestInteractionId: null,
      latestInteractionTitle: null,
      latestInteractionOccurredAt: null,
      sharedOrganizations: [],
      sharedOrganizationNames: [],
      sharedProjects: [],
      sharedProjectNames: [],
    }
    map.set(key, acc)
  }
  return acc
}

function classifyTenurePair(
  a: PersonOrgTenure,
  b: PersonOrgTenure,
): PairwiseSharedOrganizationRelation {
  if (a.isCurrent && b.isCurrent) return 'both_current'
  const aEnd = a.isCurrent ? '9999-12-31' : a.endedOn
  const bEnd = b.isCurrent ? '9999-12-31' : b.endedOn
  const disjoint =
    (aEnd !== null && b.startedOn !== null && aEnd < b.startedOn) ||
    (bEnd !== null && a.startedOn !== null && bEnd < a.startedOn)
  return disjoint ? 'alumni' : 'overlapping'
}

const ORG_RELATION_RANK: Record<PairwiseSharedOrganizationRelation, number> = {
  both_current: 3,
  overlapping: 2,
  alumni: 1,
}

function bestOrgRelation(
  tenuresA: readonly PersonOrgTenure[],
  tenuresB: readonly PersonOrgTenure[],
): PairwiseSharedOrganizationRelation {
  let best: PairwiseSharedOrganizationRelation = 'alumni'
  for (const a of tenuresA) {
    for (const b of tenuresB) {
      const relation = classifyTenurePair(a, b)
      if (ORG_RELATION_RANK[relation] > ORG_RELATION_RANK[best]) {
        best = relation
        if (best === 'both_current') return best
      }
    }
  }
  return best
}

function parseTimestampMs(value: string | null): number | null {
  if (value === null) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

function recordInteractionPair(
  acc: PairAccumulator,
  interaction: { id: string; title: string | null; occurredAt: string | null },
  participantCount: number,
  asOf: string,
): void {
  const daysAgo =
    interaction.occurredAt !== null ? Math.max(0, daysBetween(interaction.occurredAt, asOf)) : null
  acc.sharedInteractions.push({ participantCount, daysAgo })
  acc.sharedInteractionCount += 1
  if (participantCount <= 4) acc.smallGroupInteractionCount += 1

  const incomingAt = interaction.occurredAt
  const currentAt = acc.latestInteractionOccurredAt
  const incomingMs = parseTimestampMs(incomingAt)
  const currentMs = parseTimestampMs(currentAt)
  const isNewer =
    acc.latestInteractionId === null ||
    (incomingMs !== null && currentMs !== null
      ? incomingMs > currentMs || (incomingMs === currentMs && interaction.id > acc.latestInteractionId)
      : incomingAt !== null && currentAt === null
        ? true
        : incomingAt === null && currentAt === null
          ? interaction.id > acc.latestInteractionId
          : incomingAt !== null && currentAt !== null &&
            (incomingAt > currentAt || (incomingAt === currentAt && interaction.id > acc.latestInteractionId)))
  if (isNewer) {
    acc.latestInteractionId = interaction.id
    acc.latestInteractionTitle = interaction.title
    acc.latestInteractionOccurredAt = incomingAt
  }
}

function loadRawFriendGraphRows() {
  return Promise.all([
    db
      .selectFrom('people')
      .where('archivedAt', 'is', null)
      .select(['id', 'fullName', 'headline', 'isSelf', 'currentTitle', 'currentOrganizationId'])
      .execute(),
    db.selectFrom('relationshipStrengths').select(['personId', 'relationshipStrength']).execute(),
    db
      .selectFrom('personRelationships')
      .select(['fromPersonId', 'toPersonId', 'kind', 'strength', 'endedOn'])
      .execute(),
    db
      .selectFrom('interactions')
      .where('archivedAt', 'is', null)
      .select(['id', 'title', 'occurredAt'])
      .execute(),
    db
      .selectFrom('interactionParticipants')
      .select(['id', 'interactionId', 'personId'])
      .execute(),
    db.selectFrom('organizations').where('archivedAt', 'is', null).select(['id', 'name']).execute(),
    db
      .selectFrom('affiliations')
      .select(['personId', 'organizationId', 'title', 'role', 'startedOn', 'endedOn', 'isCurrent', 'isPrimary'])
      .execute(),
    db.selectFrom('projects').where('archivedAt', 'is', null).select(['id', 'name']).execute(),
    db.selectFrom('projectPeople').select(['projectId', 'personId']).execute(),
    db
      .selectFrom('taskPeople')
      .innerJoin('tasks', 'tasks.id', 'taskPeople.taskId')
      .where('tasks.archivedAt', 'is', null)
      .where('tasks.status', 'not in', ['done', 'cancelled'])
      .select(['taskPeople.personId'])
      .distinct()
      .execute(),
  ])
}

/**
 * Load active people, explicit relationships, past interactions, org tenures,
 * and active projects, then build the weighted undirected person-to-person
 * friend graph using {@link pairwiseTieStrength}.
 */
export async function buildFriendGraph(asOf = nowIso()): Promise<FriendGraph> {
  const [
    peopleRows,
    strengthRows,
    relationshipRows,
    interactionRows,
    participantRows,
    organizationRows,
    affiliationRows,
    projectRows,
    projectPeopleRows,
    openTaskPersonRows,
  ] = await loadRawFriendGraphRows()

  const peopleWithOpenTasks = new Set(openTaskPersonRows.map((row) => row.personId))

  const strengthByPerson = new Map<string, number | null>()
  for (const row of strengthRows) {
    if (row.personId !== null) strengthByPerson.set(row.personId, row.relationshipStrength)
  }

  let selfId: string | null = null
  const peopleById = new Map<string, GraphPersonRecord>()
  for (const row of peopleRows) {
    const isSelf = row.isSelf === 1
    if (isSelf && selfId === null) selfId = row.id
    peopleById.set(row.id, {
      id: row.id,
      fullName: row.fullName,
      headline: row.headline,
      isSelf,
      currentTitle: row.currentTitle,
      currentOrganizationId: row.currentOrganizationId,
      relationshipStrength: isSelf ? null : (strengthByPerson.get(row.id) ?? null),
    })
  }

  const organizationsById = new Map(organizationRows.map((org) => [org.id, org]))
  const projectsById = new Map(projectRows.map((project) => [project.id, project]))
  const pairs = new Map<string, PairAccumulator>()

  if (selfId !== null) {
    for (const person of peopleById.values()) {
      if (
        person.id !== selfId &&
        peopleWithOpenTasks.has(person.id) &&
        person.relationshipStrength !== null &&
        person.relationshipStrength > 0
      ) {
        getOrCreatePair(pairs, selfId, person.id)
      }
    }
  }

  for (const row of relationshipRows) {
    if (row.fromPersonId === row.toPersonId) continue
    if (!peopleById.has(row.fromPersonId) || !peopleById.has(row.toPersonId)) continue
    const acc = getOrCreatePair(pairs, row.fromPersonId, row.toPersonId)
    acc.explicitRelationships.push({ kind: row.kind, strength: row.strength, endedOn: row.endedOn })
    const normalizedKind = row.kind.trim() ? normalizeRelationshipKind(row.kind) : 'knows'
    const isActive = row.endedOn === null || row.endedOn.trim() === ''
    const effective = effectiveRelationshipStrength(normalizedKind, row.strength)
    const prev = acc.explicitKindMeta.get(normalizedKind)
    if (!prev || (isActive && !prev.isActive) || (isActive === prev.isActive && effective > prev.effective)) {
      acc.explicitKindMeta.set(normalizedKind, { isActive, effective })
    }
  }

  const asOfMs = parseTimestampMs(asOf)
  const interactionById = new Map<string, (typeof interactionRows)[number]>()
  for (const row of interactionRows) {
    if (row.occurredAt !== null) {
      const occurredMs = parseTimestampMs(row.occurredAt)
      if (occurredMs !== null && asOfMs !== null) {
        if (occurredMs > asOfMs) continue
      } else if (row.occurredAt > asOf) {
        continue
      }
    }
    interactionById.set(row.id, row)
  }

  // Count ALL distinct participant rows (including unlinked and archived
  // attendees) before applying the >20 broadcast cutoff, size weighting, and
  // single-participant implicit-self rule so archiving/unlinked rows cannot
  // shrink a broadcast into a small group or manufacture fake 1:1 self ties.
  const totalParticipantsByInteraction = new Map<string, Set<string>>()
  const activeParticipantsByInteraction = new Map<string, Set<string>>()
  for (const row of participantRows) {
    if (!interactionById.has(row.interactionId)) continue
    const totalSet = totalParticipantsByInteraction.get(row.interactionId) ?? new Set<string>()
    totalSet.add(row.personId !== null ? `p:${row.personId}` : `u:${row.id}`)
    totalParticipantsByInteraction.set(row.interactionId, totalSet)

    if (row.personId !== null && peopleById.has(row.personId)) {
      const activeSet = activeParticipantsByInteraction.get(row.interactionId) ?? new Set<string>()
      activeSet.add(row.personId)
      activeParticipantsByInteraction.set(row.interactionId, activeSet)
    }
  }

  for (const [interactionId, totalSet] of totalParticipantsByInteraction) {
    const interaction = interactionById.get(interactionId)
    if (!interaction) continue
    const totalCount = totalSet.size
    const activePeople = [...(activeParticipantsByInteraction.get(interactionId) ?? [])]
    if (totalCount === 1 && activePeople.length === 1 && selfId !== null && activePeople[0] !== selfId) {
      recordInteractionPair(getOrCreatePair(pairs, selfId, activePeople[0]!), interaction, 2, asOf)
    } else if (totalCount >= 2 && totalCount <= MAX_TIE_INTERACTION_PARTICIPANTS) {
      for (let i = 0; i < activePeople.length; i += 1) {
        for (let j = i + 1; j < activePeople.length; j += 1) {
          recordInteractionPair(
            getOrCreatePair(pairs, activePeople[i]!, activePeople[j]!),
            interaction,
            totalCount,
            asOf,
          )
        }
      }
    }
  }

  const affiliationsByOrg = new Map<string, Map<string, PersonOrgTenure[]>>()
  const addTenure = (personId: string, tenure: PersonOrgTenure): void => {
    const byPerson = affiliationsByOrg.get(tenure.organizationId) ?? new Map<string, PersonOrgTenure[]>()
    const list = byPerson.get(personId) ?? []
    list.push(tenure)
    byPerson.set(personId, list)
    affiliationsByOrg.set(tenure.organizationId, byPerson)
  }

  for (const row of affiliationRows) {
    const org = organizationsById.get(row.organizationId)
    if (!org || !peopleById.has(row.personId)) continue
    addTenure(row.personId, {
      organizationId: row.organizationId,
      organizationName: org.name,
      title: row.title,
      role: row.role,
      startedOn: row.startedOn,
      endedOn: row.endedOn,
      isCurrent: row.isCurrent === 1 && row.endedOn === null,
      isPrimary: row.isPrimary === 1,
    })
  }

  for (const person of peopleById.values()) {
    if (!person.currentOrganizationId) continue
    const org = organizationsById.get(person.currentOrganizationId)
    if (!org || (affiliationsByOrg.get(org.id)?.get(person.id)?.length ?? 0) > 0) continue
    addTenure(person.id, {
      organizationId: org.id,
      organizationName: org.name,
      title: person.currentTitle,
      role: null,
      startedOn: null,
      endedOn: null,
      isCurrent: true,
      isPrimary: true,
    })
  }

  // Cap quadratic coworker/project clique expansion (>100 members) while keeping all org affiliates indexed.
  const MAX_SHARED_GROUP_CLIQUE_SIZE = 100
  for (const [orgId, byPerson] of affiliationsByOrg) {
    const org = organizationsById.get(orgId)
    if (!org || byPerson.size > MAX_SHARED_GROUP_CLIQUE_SIZE) continue
    const entries = [...byPerson.entries()]
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const [personA, tenuresA] = entries[i]!
        const [personB, tenuresB] = entries[j]!
        const acc = getOrCreatePair(pairs, personA, personB)
        acc.sharedOrganizations.push({ name: org.name, relation: bestOrgRelation(tenuresA, tenuresB) })
        acc.sharedOrganizationNames.push(org.name)
      }
    }
  }

  const membersByProject = new Map<string, Set<string>>()
  for (const row of projectPeopleRows) {
    if (!projectsById.has(row.projectId) || !peopleById.has(row.personId)) continue
    const set = membersByProject.get(row.projectId) ?? new Set<string>()
    set.add(row.personId)
    membersByProject.set(row.projectId, set)
  }

  for (const [projectId, memberSet] of membersByProject) {
    const project = projectsById.get(projectId)
    if (!project || memberSet.size > MAX_SHARED_GROUP_CLIQUE_SIZE) continue
    const members = [...memberSet]
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const acc = getOrCreatePair(pairs, members[i]!, members[j]!)
        acc.sharedProjects.push({ name: project.name })
        acc.sharedProjectNames.push(project.name)
      }
    }
  }

  const edgesByPair = new Map<string, PairwiseEdge>()
  const adjacency = new Map<string, NeighborEdge[]>()
  const pushNeighbor = (from: string, otherPersonId: string, edge: PairwiseEdge): void => {
    const list = adjacency.get(from) ?? []
    list.push({ otherPersonId, edge })
    adjacency.set(from, list)
  }

  for (const [key, acc] of pairs) {
    const otherFromSelf =
      selfId === acc.personA ? acc.personB : selfId === acc.personB ? acc.personA : null
    const hasDirectSelfSignal =
      otherFromSelf !== null &&
      (acc.explicitRelationships.length > 0 ||
        acc.sharedInteractionCount > 0 ||
        peopleWithOpenTasks.has(otherFromSelf))
    const selfStrengthFloor = hasDirectSelfSignal
      ? (peopleById.get(otherFromSelf)?.relationshipStrength ?? null)
      : null

    const tie = pairwiseTieStrength({
      explicitRelationships: acc.explicitRelationships,
      sharedInteractions: acc.sharedInteractions,
      sharedOrganizations: acc.sharedOrganizations,
      sharedProjects: acc.sharedProjects,
      selfStrengthFloor,
    })
    if (tie.score <= 0) continue

    const explicitKinds = [...acc.explicitKindMeta.entries()]
      .sort(
        (a, b) =>
          Number(b[1].isActive) - Number(a[1].isActive) ||
          b[1].effective - a[1].effective ||
          a[0].localeCompare(b[0]),
      )
      .map(([kind]) => kind)

    const edge: PairwiseEdge = {
      personA: acc.personA,
      personB: acc.personB,
      score: tie.score,
      strength: tie.strength,
      summary: tie.summary,
      reasons: tie.reasons,
      explicitKinds,
      sharedInteractionCount: acc.sharedInteractionCount,
      smallGroupInteractionCount: acc.smallGroupInteractionCount,
      latestInteractionId: acc.latestInteractionId,
      latestInteractionTitle: acc.latestInteractionTitle,
      sharedOrganizations: [...new Set(acc.sharedOrganizationNames)].sort(),
      sharedProjects: [...new Set(acc.sharedProjectNames)].sort(),
    }

    edgesByPair.set(key, edge)
    pushNeighbor(acc.personA, acc.personB, edge)
    pushNeighbor(acc.personB, acc.personA, edge)
  }

  for (const list of adjacency.values()) {
    list.sort((a, b) => b.edge.score - a.edge.score || a.otherPersonId.localeCompare(b.otherPersonId))
  }

  return { asOf, selfId, peopleById, organizationsById, affiliationsByOrg, adjacency, edgesByPair }
}
