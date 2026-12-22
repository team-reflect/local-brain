import { db } from '../db/client'
import { newId } from '../db/id'
import type { DatabaseIdentity } from '../db/identity'
import { nowIso } from '../db/time'
import { planOrganizationInsert } from '../domains/organizations/profile-records'
import { planPersonInsert } from '../domains/people/profile-records'
import { validateNewPersonRelationship } from '../domains/relationships/validators'
import { ValidationError } from '../validation'
import type { ApplyContext } from './apply-context'
import { loadAffiliationPairs, loadRelationshipKeys } from './apply-store'
import type { ExtractionResult } from './contracts'
import {
  matchOrganization,
  matchPerson,
  matchProject,
  type OrganizationCandidate,
  type PersonCandidate,
} from './match'

/**
 * Network-entity appliers for {@link applyExtraction}: people, organizations,
 * projects, and the person↔organization affiliations between them. People and
 * organizations resolve to an existing row or a validated new row with profile
 * search chunks. Projects are manual user structure: extraction may link
 * existing projects, but misses become suggestions and are never written.
 * Below-threshold entities also become suggestions.
 */

export async function applyPeople(
  ctx: ApplyContext,
  people: ExtractionResult['people'],
  databaseIdentity: DatabaseIdentity,
): Promise<void> {
  for (const person of people) {
    if (!ctx.accepts(person.confidence)) {
      ctx.suggest('person', person.ref, person.fullName, person.confidence)
      continue
    }
    const matchId = matchPerson(person, ctx.candidates.people)
    if (matchId) {
      ctx.resolve(person.ref, 'person', matchId)
      ctx.summary.people.matched++
      continue
    }
    const planned = await planPersonInsert(
      {
        fullName: person.fullName,
        preferredName: person.preferredName ?? null,
        primaryEmail: person.primaryEmail ?? null,
        primaryPhone: person.primaryPhone ?? null,
        headline: person.headline ?? null,
        location: person.location ?? null,
      },
      databaseIdentity,
    )
    ctx.inserts.people.push(...planned.statements)
    // Make the new row matchable so two refs for the same person collapse.
    const candidate: PersonCandidate = {
      id: planned.id,
      fullName: planned.clean.fullName,
      primaryEmail: planned.clean.primaryEmail ?? null,
    }
    ctx.candidates.people.push(candidate)
    ctx.resolve(person.ref, 'person', planned.id)
    ctx.summary.people.created++
  }
}

export async function applyOrganizations(
  ctx: ApplyContext,
  organizations: ExtractionResult['organizations'],
  databaseIdentity: DatabaseIdentity,
): Promise<void> {
  for (const organization of organizations) {
    if (!ctx.accepts(organization.confidence)) {
      ctx.suggest('organization', organization.ref, organization.name, organization.confidence)
      continue
    }
    const matchId = matchOrganization(organization, ctx.candidates.organizations)
    if (matchId) {
      ctx.resolve(organization.ref, 'organization', matchId)
      ctx.summary.organizations.matched++
      continue
    }
    const planned = await planOrganizationInsert(
      {
        name: organization.name,
        kind: organization.kind ?? null,
        domain: organization.domain ?? null,
        location: organization.location ?? null,
      },
      databaseIdentity,
    )
    ctx.inserts.organizations.push(...planned.statements)
    const candidate: OrganizationCandidate = {
      id: planned.id,
      name: planned.clean.name,
      domain: planned.clean.domain ?? null,
    }
    ctx.candidates.organizations.push(candidate)
    ctx.resolve(organization.ref, 'organization', planned.id)
    ctx.summary.organizations.created++
  }
}

export function applyProjects(ctx: ApplyContext, projects: ExtractionResult['projects']): void {
  for (const project of projects) {
    if (!ctx.accepts(project.confidence)) {
      ctx.suggest('project', project.ref, project.name, project.confidence)
      continue
    }
    const matchId = matchProject(project, ctx.candidates.projects)
    if (matchId) {
      ctx.resolve(project.ref, 'project', matchId)
      ctx.summary.projects.matched++
      continue
    }
    ctx.suggest('project', project.ref, project.name, project.confidence)
  }
}

export async function applyAffiliations(
  ctx: ApplyContext,
  affiliations: ExtractionResult['affiliations'],
  databaseIdentity: DatabaseIdentity,
): Promise<void> {
  const existing = await loadAffiliationPairs(
    [...ctx.resolved.values()].filter((r) => r.type === 'person').map((r) => r.id),
    databaseIdentity,
  )
  for (const affiliation of affiliations) {
    if (!ctx.accepts(affiliation.confidence)) continue
    const person = ctx.resolved.get(affiliation.personRef)
    const organization = ctx.resolved.get(affiliation.organizationRef)
    if (person?.type !== 'person' || organization?.type !== 'organization') continue
    const pairKey = `${person.id}:${organization.id}`
    if (existing.has(pairKey)) continue
    existing.add(pairKey)
    ctx.inserts.affiliations.push(
      db.insertInto('affiliations').values({
        id: newId(),
        personId: person.id,
        organizationId: organization.id,
        title: affiliation.title ?? null,
        role: affiliation.role ?? null,
        isCurrent: affiliation.isCurrent ? 1 : 0,
        startedOn: affiliation.startedOn ?? null,
        endedOn: affiliation.endedOn ?? null,
      }),
    )
    ctx.summary.affiliations.created++
  }
}

export async function applyRelationships(
  ctx: ApplyContext,
  relationships: ExtractionResult['relationships'],
  databaseIdentity: DatabaseIdentity,
): Promise<void> {
  if (relationships.length === 0) return
  const personIds = [...ctx.resolved.values()].filter((r) => r.type === 'person').map((r) => r.id)
  const existing = await loadRelationshipKeys(personIds, databaseIdentity)
  const now = nowIso()

  for (const relationship of relationships) {
    if (!ctx.accepts(relationship.confidence)) continue
    const fromPerson = ctx.resolved.get(relationship.fromPersonRef)
    const toPerson = ctx.resolved.get(relationship.toPersonRef)
    if (fromPerson?.type !== 'person' || toPerson?.type !== 'person') continue
    if (fromPerson.id === toPerson.id) continue

    let validated
    try {
      validated = validateNewPersonRelationship({
        fromPersonId: fromPerson.id,
        toPersonId: toPerson.id,
        kind: relationship.kind,
        ...(relationship.direction != null ? { direction: relationship.direction } : {}),
        strength: relationship.strength ?? null,
        confidence: relationship.confidence ?? null,
        startedOn: relationship.startedOn ?? null,
        endedOn: relationship.endedOn ?? null,
        notes: relationship.notes ?? null,
      })
    } catch (error) {
      if (error instanceof ValidationError) continue
      throw error
    }

    const dedupeKey = `${validated.fromPersonId}\u0000${validated.toPersonId}\u0000${validated.kind}`
    if (existing.has(dedupeKey)) continue
    existing.add(dedupeKey)

    const evidenceRefId =
      relationship.evidence.length > 0
        ? ctx.pushPrimaryEvidence(
            'person',
            validated.fromPersonId,
            relationship.evidence,
            `relationship:${validated.kind}:${validated.toPersonId}`,
          )
        : null

    ctx.inserts.relationships.push(
      db.insertInto('personRelationships').values({
        id: newId(),
        fromPersonId: validated.fromPersonId,
        toPersonId: validated.toPersonId,
        kind: validated.kind,
        direction: validated.direction,
        strength: validated.strength,
        confidence: validated.confidence,
        startedOn: validated.startedOn,
        endedOn: validated.endedOn,
        notes: validated.notes,
        evidenceRefId,
        sourceId: null,
        createdAt: now,
        updatedAt: now,
      }),
    )
    ctx.summary.relationships.created++
  }
}
