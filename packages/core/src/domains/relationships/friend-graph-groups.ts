import type { PairwiseSharedOrganizationRelation } from './strength'

/**
 * Maximum group size for full pairwise clique expansion across shared
 * organizations and projects. Groups larger than this threshold expand in
 * O(|seeds| * |group| + |existingPairs|) instead of O(|group|^2).
 */
export const MAX_SHARED_GROUP_CLIQUE_SIZE = 100

export interface TenureSummary {
  startedOn: string | null
  endedOn: string | null
  isCurrent: boolean
}

export interface PairEndpoints {
  personA: string
  personB: string
}

const ORG_RELATION_RANK: Record<PairwiseSharedOrganizationRelation, number> = {
  both_current: 3,
  overlapping: 2,
  alumni: 1,
}

function classifyTenurePair(
  a: TenureSummary,
  b: TenureSummary,
): PairwiseSharedOrganizationRelation {
  if (a.isCurrent && b.isCurrent) return 'both_current'
  const aEnd = a.isCurrent ? '9999-12-31' : a.endedOn
  const bEnd = b.isCurrent ? '9999-12-31' : b.endedOn
  const disjoint =
    (aEnd !== null && b.startedOn !== null && aEnd < b.startedOn) ||
    (bEnd !== null && a.startedOn !== null && bEnd < a.startedOn)
  return disjoint ? 'alumni' : 'overlapping'
}

/** Pick the strongest shared-organization relation across two people's tenures. */
export function bestOrgRelation(
  tenuresA: readonly TenureSummary[],
  tenuresB: readonly TenureSummary[],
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

/**
 * Collect seed people whose pairs should always be expanded even in groups
 * exceeding {@link MAX_SHARED_GROUP_CLIQUE_SIZE}: `self`, any caller-supplied
 * focus targets, and everyone already directly connected to `self`.
 */
export function collectRelevantGroupSeeds(
  selfId: string | null,
  focusPersonIds: ReadonlySet<string> | undefined,
  existingPairs: Iterable<PairEndpoints>,
): Set<string> {
  const seeds = new Set<string>()
  if (selfId !== null) seeds.add(selfId)
  if (focusPersonIds) {
    for (const id of focusPersonIds) seeds.add(id)
  }
  if (selfId !== null) {
    for (const pair of existingPairs) {
      if (pair.personA === selfId) seeds.add(pair.personB)
      else if (pair.personB === selfId) seeds.add(pair.personA)
    }
  }
  return seeds
}

/**
 * Visit all pairs in a shared organization or project. For groups up to
 * {@link MAX_SHARED_GROUP_CLIQUE_SIZE}, expands the full pairwise clique; for
 * larger groups, expands all pairs incident to `relevantSeeds` and enriches all
 * pre-existing pairs whose endpoints both belong to the group without
 * double-counting.
 */
export function visitSharedGroupPairs(
  members: readonly string[],
  hasMember: (personId: string) => boolean,
  relevantSeeds: ReadonlySet<string>,
  existingPairs: Iterable<PairEndpoints>,
  onPair: (personA: string, personB: string) => void,
): void {
  if (members.length <= MAX_SHARED_GROUP_CLIQUE_SIZE) {
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        onPair(members[i]!, members[j]!)
      }
    }
    return
  }

  const seedsInGroup = new Set<string>()
  for (const seed of relevantSeeds) {
    if (hasMember(seed)) seedsInGroup.add(seed)
  }

  for (const seed of seedsInGroup) {
    for (const other of members) {
      if (other === seed) continue
      if (seedsInGroup.has(other) && other < seed) continue
      onPair(seed, other)
    }
  }

  for (const pair of existingPairs) {
    if (seedsInGroup.has(pair.personA) || seedsInGroup.has(pair.personB)) continue
    if (hasMember(pair.personA) && hasMember(pair.personB)) {
      onPair(pair.personA, pair.personB)
    }
  }
}

export interface ExpandSharedGroupsParams<TTenure extends TenureSummary> {
  affiliationsByOrg: ReadonlyMap<string, ReadonlyMap<string, readonly TTenure[]>>
  organizationsById: ReadonlyMap<string, { name: string }>
  membersByProject: ReadonlyMap<string, ReadonlySet<string>>
  projectsById: ReadonlyMap<string, { name: string }>
  selfId: string | null
  focusPersonIds?: ReadonlySet<string> | undefined
  existingPairs: () => Iterable<PairEndpoints>
  onOrgPair: (
    personA: string,
    personB: string,
    orgName: string,
    relation: PairwiseSharedOrganizationRelation,
  ) => void
  onProjectPair: (personA: string, personB: string, projectName: string) => void
}

/**
 * Expand shared organization and project edges across small groups (full
 * clique) first so direct `self` neighbors from small groups are included in
 * the seed set before expanding larger (>100 member) groups in linear time.
 */
export function expandSharedGroups<TTenure extends TenureSummary>(
  params: ExpandSharedGroupsParams<TTenure>,
): void {
  const {
    affiliationsByOrg,
    organizationsById,
    membersByProject,
    projectsById,
    selfId,
    focusPersonIds,
    existingPairs,
    onOrgPair,
    onProjectPair,
  } = params

  const recordOrg = (
    orgName: string,
    byPerson: ReadonlyMap<string, readonly TTenure[]>,
    seeds: ReadonlySet<string>,
  ): void => {
    visitSharedGroupPairs(
      [...byPerson.keys()],
      (id) => byPerson.has(id),
      seeds,
      existingPairs(),
      (a, b) => onOrgPair(a, b, orgName, bestOrgRelation(byPerson.get(a)!, byPerson.get(b)!)),
    )
  }

  const recordProject = (
    projectName: string,
    memberSet: ReadonlySet<string>,
    seeds: ReadonlySet<string>,
  ): void => {
    visitSharedGroupPairs(
      [...memberSet],
      (id) => memberSet.has(id),
      seeds,
      existingPairs(),
      (a, b) => onProjectPair(a, b, projectName),
    )
  }

  const emptySeeds = new Set<string>()
  const largeOrgs: Array<[string, ReadonlyMap<string, readonly TTenure[]>]> = []
  for (const [orgId, byPerson] of affiliationsByOrg) {
    const org = organizationsById.get(orgId)
    if (!org) continue
    if (byPerson.size <= MAX_SHARED_GROUP_CLIQUE_SIZE) recordOrg(org.name, byPerson, emptySeeds)
    else largeOrgs.push([org.name, byPerson])
  }

  const largeProjects: Array<[string, ReadonlySet<string>]> = []
  for (const [projectId, memberSet] of membersByProject) {
    const project = projectsById.get(projectId)
    if (!project) continue
    if (memberSet.size <= MAX_SHARED_GROUP_CLIQUE_SIZE) recordProject(project.name, memberSet, emptySeeds)
    else largeProjects.push([project.name, memberSet])
  }

  if (largeOrgs.length > 0 || largeProjects.length > 0) {
    const relevantSeeds = collectRelevantGroupSeeds(selfId, focusPersonIds, existingPairs())
    for (const [orgName, byPerson] of largeOrgs) recordOrg(orgName, byPerson, relevantSeeds)
    for (const [projectName, memberSet] of largeProjects) {
      recordProject(projectName, memberSet, relevantSeeds)
    }
  }
}
