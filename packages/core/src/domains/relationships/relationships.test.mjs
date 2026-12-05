import { beforeEach, describe, expect, it } from 'vitest'
import {
  applyExtraction,
  db,
  deletePersonRelationship,
  findIntroPaths,
  getGraph,
  getPersonConnections,
  listAllPersonRelationships,
  listPersonRelationships,
  newId,
  parseExtractionResult,
  updatePersonRelationship,
  upsertPersonRelationship,
  ValidationError,
} from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from '../../db/sqlite-harness.mjs'

const AS_OF = '2026-06-20T12:00:00.000Z'

async function insertPerson(id, fullName, extra = {}) {
  await db
    .insertInto('people')
    .values({ id, fullName, isSelf: 0, ...extra })
    .execute()
}

async function insertOrg(id, name, extra = {}) {
  await db
    .insertInto('organizations')
    .values({ id, name, ...extra })
    .execute()
}

async function insertAffiliation(personId, organizationId, extra = {}) {
  await db
    .insertInto('affiliations')
    .values({
      id: newId(),
      personId,
      organizationId,
      isCurrent: 1,
      isPrimary: 1,
      ...extra,
    })
    .execute()
}

async function insertInteraction(id, title, occurredAt, participantIds) {
  await db
    .insertInto('interactions')
    .values({ id, kind: 'meeting', title, occurredAt })
    .execute()
  for (const personId of participantIds) {
    await db
      .insertInto('interactionParticipants')
      .values({ id: newId(), interactionId: id, personId })
      .execute()
  }
}

describe('person relationships CRUD & projections (real SQLite)', () => {
  beforeEach(() => installSqliteBridge(freshDatabase()))

  it('canonicalizes undirected upserts, preserves directed direction, and updates/deletes cleanly', async () => {
    await insertPerson('p-self', 'Alex Self', { isSelf: 1 })
    await insertPerson('p-a', 'Alice Adams', { headline: 'Founder' })
    await insertPerson('p-b', 'Bob Brown', { headline: 'Engineer' })
    await insertPerson('p-archived', 'Archived User', { archivedAt: AS_OF })

    // Reversed undirected endpoints canonicalize so fromPersonId < toPersonId.
    const first = await upsertPersonRelationship({
      fromPersonId: 'p-b',
      toPersonId: 'p-a',
      kind: 'Close Friend',
      notes: 'College roommates',
    })
    expect(first.fromPersonId).toBe('p-a')
    expect(first.toPersonId).toBe('p-b')
    expect(first.kind).toBe('close_friend')
    expect(first.direction).toBe('undirected')
    expect(first.notes).toBe('College roommates')

    // Re-upserting with opposite order updates the same row rather than duplicating.
    const updated = await upsertPersonRelationship({
      fromPersonId: 'p-a',
      toPersonId: 'p-b',
      kind: 'close_friend',
      strength: 5,
    })
    expect(updated.id).toBe(first.id)
    expect(updated.strength).toBe(5)
    expect(updated.notes).toBe('College roommates')

    // Directed relationship preserves endpoint order and projects outgoing/incoming roles.
    const directed = await upsertPersonRelationship({
      fromPersonId: 'p-b',
      toPersonId: 'p-a',
      kind: 'introduced_by',
      notes: 'Met at YC',
    })
    expect(directed.fromPersonId).toBe('p-b')
    expect(directed.toPersonId).toBe('p-a')
    expect(directed.direction).toBe('directed')

    // Archived counterparty is filtered out of listPersonRelationships & listAllPersonRelationships.
    await upsertPersonRelationship({
      fromPersonId: 'p-a',
      toPersonId: 'p-archived',
      kind: 'friend',
    })

    // Self-loop rejected.
    await expect(
      upsertPersonRelationship({ fromPersonId: 'p-a', toPersonId: 'p-a', kind: 'friend' }),
    ).rejects.toBeInstanceOf(ValidationError)

    const aliceRels = await listPersonRelationships('p-a')
    expect(aliceRels).toHaveLength(2)
    expect(aliceRels[0]).toMatchObject({
      otherPersonId: 'p-b',
      otherPersonName: 'Bob Brown',
      otherPersonHeadline: 'Engineer',
      kind: 'close_friend',
      role: 'mutual',
      effectiveStrength: 5,
    })
    expect(aliceRels[1]).toMatchObject({
      otherPersonId: 'p-b',
      kind: 'introduced_by',
      direction: 'directed',
      role: 'incoming',
      effectiveStrength: 3,
    })

    const bobRels = await listPersonRelationships('p-b')
    expect(bobRels.find((r) => r.kind === 'introduced_by')?.role).toBe('outgoing')

    const allActive = await listAllPersonRelationships()
    expect(allActive).toHaveLength(2)

    // Updating direction to undirected canonicalizes reversed endpoints.
    expect(await updatePersonRelationship(directed.id, { direction: 'undirected', strength: 4 })).toBe(1)
    const allAfter = await listAllPersonRelationships()
    const changed = allAfter.find((r) => r.id === directed.id)
    expect(changed?.fromPersonId).toBe('p-a')
    expect(changed?.toPersonId).toBe('p-b')
    expect(changed?.strength).toBe(4)

    expect(await deletePersonRelationship(directed.id)).toBe(1)
    expect(await listAllPersonRelationships()).toHaveLength(1)
  })
})

describe('warm-intro pathfinding & person connections (real SQLite)', () => {
  beforeEach(() => installSqliteBridge(freshDatabase()))

  it('finds direct, 2-hop, and 3-hop paths and penalizes weak-link bottlenecks', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await insertPerson('bridge-balanced', 'Balanced Bridge')
    await insertPerson('bridge-weak', 'Weak Bridge')
    await insertPerson('hop-2', 'Middle Hop')
    await insertPerson('target', 'Target Person', { headline: 'CEO' })
    await insertPerson('far-target', 'Far Target')

    // Balanced 2-hop: self <-> bridge-balanced (close_friend: 90) <-> target (friend: 72)
    await upsertPersonRelationship({ fromPersonId: 'self', toPersonId: 'bridge-balanced', kind: 'close_friend' })
    await upsertPersonRelationship({ fromPersonId: 'bridge-balanced', toPersonId: 'target', kind: 'friend' })

    // Lopsided 2-hop: self <-> bridge-weak (close_friend + 1:1 -> 100) <-> target (1 recent 6-person meeting -> 6)
    await upsertPersonRelationship({ fromPersonId: 'self', toPersonId: 'bridge-weak', kind: 'close_friend' })
    await insertInteraction('i-self-weak', '1:1', '2026-06-15T12:00:00.000Z', ['self', 'bridge-weak'])
    await insertPerson('extra-1', 'Extra 1')
    await insertPerson('extra-2', 'Extra 2')
    await insertPerson('extra-3', 'Extra 3')
    await insertPerson('extra-4', 'Extra 4')
    await insertInteraction('i-weak-target', 'Recent group sync', '2026-06-01T12:00:00.000Z', [
      'bridge-weak',
      'target',
      'extra-1',
      'extra-2',
      'extra-3',
      'extra-4',
    ])

    // 3-hop path to far-target: self -> bridge-balanced -> hop-2 -> far-target
    await upsertPersonRelationship({ fromPersonId: 'bridge-balanced', toPersonId: 'hop-2', kind: 'cofounder' })
    await upsertPersonRelationship({ fromPersonId: 'hop-2', toPersonId: 'far-target', kind: 'friend' })

    const result2 = await findIntroPaths({ kind: 'person', id: 'target' }, { maxHops: 2, asOf: AS_OF })
    expect(result2.selfId).toBe('self')
    expect(result2.target).toEqual({ kind: 'person', id: 'target', name: 'Target Person', found: true })
    expect(result2.paths.length).toBeGreaterThanOrEqual(2)
    expect(result2.paths[0].connectors[0].id).toBe('bridge-balanced')
    expect(result2.paths[0].overallScore).toBeGreaterThan(result2.paths[1].overallScore)
    expect(result2.paths[0].hopCount).toBe(2)
    expect(result2.paths[0].isDirect).toBe(false)

    // maxHops=2 does not reach far-target; maxHops=3 does.
    const far2 = await findIntroPaths({ kind: 'person', id: 'far-target' }, { maxHops: 2, asOf: AS_OF })
    expect(far2.paths).toEqual([])

    const far3 = await findIntroPaths({ kind: 'person', id: 'far-target' }, { maxHops: 3, asOf: AS_OF })
    expect(far3.paths).toHaveLength(1)
    expect(far3.paths[0].hopCount).toBe(3)
    expect(far3.paths[0].nodeIds).toEqual(['self', 'bridge-balanced', 'hop-2', 'far-target'])
    expect(far3.paths[0].connectors.map((c) => c.id)).toEqual(['bridge-balanced', 'hop-2'])
  })

  it('finds direct and 2-hop paths to an organization and weights current affiliates over alumni', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await insertPerson('connector', 'Maya Connector')
    await insertPerson('current-emp', 'Casey Current', { headline: 'VP Product' })
    await insertPerson('alumni-emp', 'Dana Alumni', { headline: 'Former Eng' })
    await insertOrg('org-acme', 'Acme Corp')

    await insertAffiliation('current-emp', 'org-acme', { title: 'VP Product', isCurrent: 1 })
    await insertAffiliation('alumni-emp', 'org-acme', {
      title: 'Staff Eng',
      isCurrent: 0,
      startedOn: '2020-01-01',
      endedOn: '2023-01-01',
    })

    // Equal tie strength from connector to both current and alumni so affiliation weight decides rank.
    await upsertPersonRelationship({ fromPersonId: 'self', toPersonId: 'connector', kind: 'close_friend' })
    await upsertPersonRelationship({ fromPersonId: 'connector', toPersonId: 'current-emp', kind: 'friend' })
    await upsertPersonRelationship({ fromPersonId: 'connector', toPersonId: 'alumni-emp', kind: 'friend' })

    const orgPaths = await findIntroPaths({ kind: 'organization', id: 'org-acme' }, { maxHops: 2, asOf: AS_OF })
    expect(orgPaths.target).toEqual({ kind: 'organization', id: 'org-acme', name: 'Acme Corp', found: true })
    expect(orgPaths.paths).toHaveLength(2)
    expect(orgPaths.paths[0].targetPerson.id).toBe('current-emp')
    expect(orgPaths.paths[0].targetAffiliation).toMatchObject({
      organizationId: 'org-acme',
      organizationName: 'Acme Corp',
      title: 'VP Product',
      isCurrent: true,
      weight: 1.0,
    })
    expect(orgPaths.paths[1].targetPerson.id).toBe('alumni-emp')
    expect(orgPaths.paths[1].targetAffiliation?.isCurrent).toBe(false)
    expect(orgPaths.paths[1].targetAffiliation?.weight).toBe(0.6)
    expect(orgPaths.paths[0].overallScore).toBeGreaterThan(orgPaths.paths[1].overallScore)

    // Direct 1-hop contact at org ranks at the top.
    await upsertPersonRelationship({ fromPersonId: 'self', toPersonId: 'current-emp', kind: 'close_friend' })
    const withDirect = await findIntroPaths({ kind: 'organization', id: 'org-acme' }, { maxHops: 2, asOf: AS_OF })
    expect(withDirect.paths[0].isDirect).toBe(true)
    expect(withDirect.paths[0].targetPerson.id).toBe('current-emp')
  })

  it('ignores >20-person broadcast interactions and future interactions', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await insertPerson('target', 'Broadcast Stranger')
    const crowd = ['self', 'target']
    for (let i = 0; i < 19; i += 1) {
      const id = `crowd-${i}`
      await insertPerson(id, `Crowd ${i}`)
      crowd.push(id)
    }
    // 21 participants -> broadcast, must be ignored.
    await insertInteraction('i-all-hands', 'Company All-Hands', '2026-06-18T12:00:00.000Z', crowd)
    // Future 1:1 interaction after AS_OF -> must be ignored.
    await insertInteraction('i-future', 'Future Coffee', '2026-06-25T12:00:00.000Z', ['self', 'target'])

    const intro = await findIntroPaths({ kind: 'person', id: 'target' }, { maxHops: 2, asOf: AS_OF })
    expect(intro.paths).toEqual([])
  })

  it('does not leak third-party recent meetings into fake 1-hop self edges and honors open-task floor', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await insertPerson('bridge', 'Bridge')
    await insertPerson('third-party', 'Third Party')
    await insertPerson('task-contact', 'Task Contact')

    await upsertPersonRelationship({ fromPersonId: 'self', toPersonId: 'bridge', kind: 'close_friend' })
    // Recent 1:1 between bridge and third-party WITHOUT self must yield a 2-hop intro, not a 1-hop direct edge.
    await insertInteraction('i-recent-third', 'Bridge + Third', '2026-06-18T12:00:00.000Z', [
      'bridge',
      'third-party',
    ])

    // Open task linked to task-contact yields a valid 1-hop direct floor from relationship_strengths.
    await db.insertInto('tasks').values({ id: 't-1', title: 'Follow up', status: 'open' }).execute()
    await db
      .insertInto('taskPeople')
      .values({ id: newId(), taskId: 't-1', personId: 'task-contact' })
      .execute()

    const thirdPaths = await findIntroPaths(
      { kind: 'person', id: 'third-party' },
      { maxHops: 2, asOf: AS_OF },
    )
    expect(thirdPaths.paths).toHaveLength(1)
    expect(thirdPaths.paths[0].isDirect).toBe(false)
    expect(thirdPaths.paths[0].nodeIds).toEqual(['self', 'bridge', 'third-party'])

    const taskPaths = await findIntroPaths(
      { kind: 'person', id: 'task-contact' },
      { maxHops: 1, asOf: AS_OF },
    )
    expect(taskPaths.paths).toHaveLength(1)
    expect(taskPaths.paths[0].isDirect).toBe(true)
    expect(taskPaths.paths[0].overallScore).toBeGreaterThanOrEqual(18)
  })

  it('computes getPersonConnections with mutual-with-self metadata and shared projects/orgs', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await insertPerson('alice', 'Alice')
    await insertPerson('bob', 'Bob')
    await insertPerson('carol', 'Carol')
    await insertOrg('org-1', 'Northwind')
    await insertAffiliation('alice', 'org-1', { isCurrent: 1 })
    await insertAffiliation('bob', 'org-1', { isCurrent: 1 })
    await db.insertInto('projects').values({ id: 'proj-1', name: 'Atlas' }).execute()
    await db
      .insertInto('projectPeople')
      .values([
        { id: newId(), projectId: 'proj-1', personId: 'alice' },
        { id: newId(), projectId: 'proj-1', personId: 'carol' },
      ])
      .execute()
    await upsertPersonRelationship({ fromPersonId: 'self', toPersonId: 'bob', kind: 'friend' })
    await upsertPersonRelationship({ fromPersonId: 'self', toPersonId: 'alice', kind: 'close_friend' })

    const connections = await getPersonConnections('alice', { asOf: AS_OF })
    // Self excluded by default.
    expect(connections.some((c) => c.personId === 'self')).toBe(false)
    expect(connections.map((c) => c.personId)).toEqual(['bob', 'carol'])
    expect(connections[0]).toMatchObject({
      personId: 'bob',
      isMutualWithSelf: true,
      sharedOrganizations: ['Northwind'],
    })
    expect(connections[0].selfTieScore).toBeGreaterThan(0)
    expect(connections[1]).toMatchObject({
      personId: 'carol',
      isMutualWithSelf: false,
      selfTieScore: null,
      sharedProjects: ['Atlas'],
    })

    const withSelf = await getPersonConnections('alice', { asOf: AS_OF, includeSelf: true })
    expect(withSelf.some((c) => c.personId === 'self' && c.isSelf)).toBe(true)
  })

  it('upgrades getGraph with relationshipStrength on person nodes and explicit relationship edges', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await insertPerson('alice', 'Alice')
    await insertPerson('bob', 'Bob')
    await insertPerson('archived', 'Archived', { archivedAt: AS_OF })

    const relSelfAlice = await upsertPersonRelationship({
      fromPersonId: 'self',
      toPersonId: 'alice',
      kind: 'close_friend',
      notes: 'Best friend',
    })
    const relAliceBob = await upsertPersonRelationship({
      fromPersonId: 'alice',
      toPersonId: 'bob',
      kind: 'mentor',
      strength: 4,
    })
    await upsertPersonRelationship({
      fromPersonId: 'alice',
      toPersonId: 'archived',
      kind: 'friend',
    })

    const graph = await getGraph()
    const aliceNode = graph.nodes.find((n) => n.id === 'alice')
    const bobNode = graph.nodes.find((n) => n.id === 'bob')
    const selfNode = graph.nodes.find((n) => n.id === 'self')

    expect(aliceNode?.relationshipStrength).toBe(5)
    expect(bobNode?.relationshipStrength).toBeNull()
    expect(selfNode?.relationshipStrength).toBeUndefined()

    const relEdges = graph.edges.filter((e) => e.kind === 'relationship')
    expect(relEdges).toHaveLength(2)
    expect(relEdges).toContainEqual({
      source: relSelfAlice.fromPersonId,
      target: relSelfAlice.toPersonId,
      kind: 'relationship',
      relationshipId: relSelfAlice.id,
      relationshipKind: 'close_friend',
      direction: 'undirected',
      strength: 5,
      notes: 'Best friend',
      endedOn: null,
    })
    expect(relEdges).toContainEqual({
      source: 'alice',
      target: 'bob',
      kind: 'relationship',
      relationshipId: relAliceBob.id,
      relationshipKind: 'mentor',
      direction: 'directed',
      strength: 4,
      notes: null,
      endedOn: null,
    })
  })

  it('preserves intro paths and connections in >100-member orgs without O(N^2) expansion', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await insertPerson('connector', 'Maya Lin')
    await insertPerson('target', 'Sarah Chen')
    await insertOrg('big-org', 'MegaCorp')

    await upsertPersonRelationship({
      fromPersonId: 'self',
      toPersonId: 'connector',
      kind: 'friend',
      strength: 4,
    })
    await insertAffiliation('connector', 'big-org')
    await insertAffiliation('target', 'big-org')
    for (let i = 0; i < 103; i += 1) {
      const id = `emp-${i}`
      await insertPerson(id, `Employee ${i}`)
      await insertAffiliation(id, 'big-org')
    }

    const intro = await findIntroPaths({ kind: 'person', id: 'target' }, { asOf: AS_OF, maxHops: 2 })
    expect(intro.paths).toHaveLength(1)
    expect(intro.paths[0].nodeIds).toEqual(['self', 'connector', 'target'])
    expect(intro.paths[0].hops[1].sharedOrganizations).toEqual(['MegaCorp'])

    const conns = await getPersonConnections('target', { asOf: AS_OF, limit: 5 })
    expect(conns.length).toBeGreaterThan(0)
    expect(conns[0].sharedOrganizations).toEqual(['MegaCorp'])
  })

  it('extracts person relationships with chunk evidence and resolves citations in listPersonRelationships', async () => {
    await insertPerson('self', 'Alex', { isSelf: 1 })
    await db
      .insertInto('interactions')
      .values({ id: 'int-intro', kind: 'email', title: 'Intro: Maya <> Sarah', occurredAt: AS_OF })
      .execute()
    await db
      .insertInto('contentChunks')
      .values({
        id: 'chunk-intro-0',
        recordType: 'interaction',
        recordId: 'int-intro',
        chunkIndex: 0,
        text: 'Maya Lin introduced Sarah Chen as her former cofounder from Stripe.',
      })
      .execute()

    const parsed = parseExtractionResult({
      people: [
        { ref: 'p1', fullName: 'Maya Lin' },
        { ref: 'p2', fullName: 'Sarah Chen' },
      ],
      relationships: [
        {
          fromPersonRef: 'p1',
          toPersonRef: 'p2',
          kind: 'cofounder',
          notes: 'Former cofounders',
          evidence: [{ chunkIndex: 0 }],
        },
      ],
    })

    const summary = await applyExtraction(
      { recordType: 'interaction', recordId: 'int-intro' },
      parsed,
    )
    expect(summary.relationships.created).toBe(1)
    expect(summary.evidence.created).toBe(1)

    // Re-applying the same extraction dedupes without error.
    const repeat = await applyExtraction(
      { recordType: 'interaction', recordId: 'int-intro' },
      parsed,
    )
    expect(repeat.relationships.created).toBe(0)

    const allPeople = await db.selectFrom('people').select(['id', 'fullName']).execute()
    const maya = allPeople.find((p) => p.fullName === 'Maya Lin')
    const rels = await listPersonRelationships(maya.id)
    expect(rels).toHaveLength(1)
    expect(rels[0].kind).toBe('cofounder')
    expect(rels[0].evidence).toMatchObject({
      recordType: 'interaction',
      recordId: 'int-intro',
      recordTitle: 'Intro: Maya <> Sarah',
    })
    expect(rels[0].evidence.snippet).toContain('Maya Lin introduced Sarah Chen')
  })
})
