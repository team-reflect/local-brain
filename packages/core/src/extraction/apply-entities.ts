import { db } from '../db/client'
import { newId } from '../db/id'
import type { DatabaseIdentity } from '../db/identity'
import { nowIso } from '../db/time'
import { planOrganizationInsert } from '../domains/organizations/profile-records'
import { planPersonInsert } from '../domains/people/profile-records'
import { validateNewPersonRelationship } from '../domains/relationships/validators'
import { ValidationError } from '../validation'
import type { ApplyContext } from './apply-context'
import {
  loadAffiliations,
  loadCurrentRoles,
  loadRelationshipKeys,
  type AffiliationRow,
  type CurrentRole,
} from './apply-store'
import type { ExtractionResult } from './contracts'
import {
  matchOrganization,
  matchPerson,
  matchProject,
  normalizeName,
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

/**
 * Pick which stored row for a person↔organization pair an explicit "current"
 * should promote: the same title, else an untitled row. Without a stated title
 * the most recently updated row will do; with one, a differently titled row is
 * another job. A row with an end date is left alone; the text being extracted may
 * well predate it.
 */
function promotableAffiliation(
  rows: readonly AffiliationRow[],
  title: string | null | undefined,
): AffiliationRow | undefined {
  const open = rows.filter((row) => !row.endedOn)
  const wanted = title ? normalizeName(title) : ''
  return (
    open.find((row) => normalizeName(row.title ?? '') === wanted) ??
    open.find((row) => !row.title?.trim()) ??
    (wanted ? undefined : open[0])
  )
}

/** Whether a cached role can describe the extracted job: no other employer or title. */
function describesSameJob(
  role: CurrentRole,
  organizationId: string,
  title: string | null | undefined,
): boolean {
  if (role.currentOrganizationId && role.currentOrganizationId !== organizationId) return false
  return !title || !role.currentTitle || normalizeName(title) === normalizeName(role.currentTitle)
}

export async function applyAffiliations(
  ctx: ApplyContext,
  affiliations: ExtractionResult['affiliations'],
  databaseIdentity: DatabaseIdentity,
): Promise<void> {
  const personIds = [
    ...new Set([...ctx.resolved.values()].filter((r) => r.type === 'person').map((r) => r.id)),
  ]
  const [rows, roles] = await Promise.all([
    loadAffiliations(personIds, databaseIdentity),
    loadCurrentRoles(personIds, databaseIdentity),
  ])
  // The schema allows one current affiliation per person, so the previous one is
  // demoted first, in statement order, exactly as the CLI's upsert_affiliation does.
  const demoteCurrent = (personId: string): void => {
    ctx.inserts.affiliations.push(
      db
        .updateTable('affiliations')
        .set({ isCurrent: 0, updatedAt: nowIso() })
        .where('personId', '=', personId)
        .where('isCurrent', '=', 1),
    )
    for (const row of rows) if (row.personId === personId) row.isCurrent = 0
  }

  for (const affiliation of affiliations) {
    if (!ctx.accepts(affiliation.confidence)) continue
    const person = ctx.resolved.get(affiliation.personRef)
    const organization = ctx.resolved.get(affiliation.organizationRef)
    if (person?.type !== 'person' || organization?.type !== 'organization') continue

    const personRows = rows.filter((row) => row.personId === person.id)
    const pairRows = personRows.filter((row) => row.organizationId === organization.id)
    if (pairRows.length > 0) {
      if (affiliation.isCurrent !== true || pairRows.some((row) => row.isCurrent === 1)) continue
      const target = promotableAffiliation(pairRows, affiliation.title)
      if (target) {
        demoteCurrent(person.id)
        ctx.inserts.affiliations.push(
          db
            .updateTable('affiliations')
            .set({ isCurrent: 1, updatedAt: nowIso() })
            .where('id', '=', target.id),
        )
        target.isCurrent = 1
        roles.delete(person.id)
        continue
      }
      // A new title at a known employer is its own row, as in the CLI. When every
      // stint there has ended, the text may simply predate that.
      const title = normalizeName(affiliation.title ?? '')
      const isNewTitle =
        title !== '' && pairRows.every((row) => normalizeName(row.title ?? '') !== title)
      if (!isNewTitle || pairRows.every((row) => row.endedOn)) continue
    }

    // The model may omit `isCurrent`. A stated job with no end date is current
    // unless that would displace a role already known to be current.
    const role = roles.get(person.id)
    const sameJob = role && describesSameJob(role, organization.id, affiliation.title)
    const isCurrent =
      affiliation.isCurrent ??
      (!affiliation.endedOn &&
        !personRows.some((row) => row.isCurrent === 1) &&
        (role === undefined || sameJob === true))
    // A current row defines the person's whole role, so carry over what was known.
    const known = isCurrent && sameJob ? role : undefined
    if (isCurrent) {
      demoteCurrent(person.id)
      roles.delete(person.id)
    }
    const row: AffiliationRow = {
      id: newId(),
      personId: person.id,
      organizationId: organization.id,
      title: affiliation.title ?? known?.currentTitle ?? null,
      isCurrent: isCurrent ? 1 : 0,
      endedOn: affiliation.endedOn ?? null,
    }
    rows.push(row)
    ctx.inserts.affiliations.push(
      db.insertInto('affiliations').values({
        ...row,
        role: affiliation.role ?? null,
        department: known?.currentDepartment ?? null,
        roleFamily: known?.roleFamily ?? null,
        seniority: known?.seniority ?? null,
        startedOn: affiliation.startedOn ?? null,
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
