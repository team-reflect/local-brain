import { db, dbForDatabase } from '../db/client'
import type { DatabaseIdentity } from '../db/identity'
import { normalizeDomain, normalizeEmail, normalizeName } from '../text/normalize'
import type { ExtractedOrganization, ExtractedPerson, ExtractedProject } from './contracts'

/**
 * Deterministic merge/upsert matching (Plan 05 step 4).
 *
 * Extraction proposes people, organizations, and project links that may already
 * exist. These pure matchers decide whether a proposed entity should reuse an
 * existing row (so a meeting transcript updates the same person instead of
 * spawning a duplicate). The apply layer owns creation policy; projects are
 * match-only because users create them deliberately. No model is involved —
 * matching is exact-key first, then normalized-name, which is conservative on
 * purpose: fuzzy/embedding matching is a deliberate follow-up.
 *
 * The field normalizers it matches on now live in `../text/normalize` so the
 * write boundary (domain validators) and the matcher fold identical keys; they
 * are re-exported here for the existing `@local-brain/core` import surface.
 */

export { normalizeDomain, normalizeEmail, normalizeName } from '../text/normalize'

export interface PersonCandidate {
  id: string
  fullName: string
  primaryEmail: string | null
  /** Normalized secondary addresses from `person_emails`. */
  otherEmails?: readonly string[]
}

export interface OrganizationCandidate {
  id: string
  name: string
  domain: string | null
}

export interface ProjectCandidate {
  id: string
  name: string
}

/**
 * Match a proposed person against existing rows: exact email first (the strong
 * signal, primary before secondary addresses), then normalized full name. Returns the matched id or null.
 */
export function matchPerson(
  proposed: Pick<ExtractedPerson, 'fullName' | 'primaryEmail'>,
  candidates: readonly PersonCandidate[],
): string | null {
  const email = normalizeEmail(proposed.primaryEmail)
  if (email) {
    const byEmail =
      candidates.find((c) => normalizeEmail(c.primaryEmail) === email) ??
      candidates.find((c) => c.otherEmails?.includes(email))
    if (byEmail) return byEmail.id
  }
  const name = normalizeName(proposed.fullName)
  if (!name) return null
  const byName = candidates.find((c) => normalizeName(c.fullName) === name)
  return byName?.id ?? null
}

/** Match a proposed organization: domain first, then normalized name. */
export function matchOrganization(
  proposed: Pick<ExtractedOrganization, 'name' | 'domain'>,
  candidates: readonly OrganizationCandidate[],
): string | null {
  const domain = normalizeDomain(proposed.domain)
  if (domain) {
    const byDomain = candidates.find((c) => normalizeDomain(c.domain) === domain)
    if (byDomain) return byDomain.id
  }
  const name = normalizeName(proposed.name)
  if (!name) return null
  const byName = candidates.find((c) => normalizeName(c.name) === name)
  return byName?.id ?? null
}

/** Match a proposed project by normalized name. */
export function matchProject(
  proposed: Pick<ExtractedProject, 'name'>,
  candidates: readonly ProjectCandidate[],
): string | null {
  const name = normalizeName(proposed.name)
  if (!name) return null
  return candidates.find((c) => normalizeName(c.name) === name)?.id ?? null
}

/** Load existing, non-archived people as match candidates. */
export async function loadPersonCandidates(
  databaseIdentity?: DatabaseIdentity,
): Promise<PersonCandidate[]> {
  const readDb = databaseIdentity ? dbForDatabase(databaseIdentity) : db
  const [people, emails] = await Promise.all([
    readDb
      .selectFrom('people')
      .where('archivedAt', 'is', null)
      .select(['id', 'fullName', 'primaryEmail'])
      .execute(),
    readDb.selectFrom('personEmails').select(['personId', 'normalizedEmail']).execute(),
  ])
  const emailsByPerson = new Map<string, string[]>()
  for (const row of emails) {
    const email = normalizeEmail(row.normalizedEmail)
    if (!email) continue
    const list = emailsByPerson.get(row.personId)
    if (list) list.push(email)
    else emailsByPerson.set(row.personId, [email])
  }
  return people.map((person) => {
    const primary = normalizeEmail(person.primaryEmail)
    const otherEmails = (emailsByPerson.get(person.id) ?? []).filter((email) => email !== primary)
    return otherEmails.length > 0 ? { ...person, otherEmails } : person
  })
}

/** Load existing, non-archived organizations as match candidates. */
export function loadOrganizationCandidates(
  databaseIdentity?: DatabaseIdentity,
): Promise<OrganizationCandidate[]> {
  return (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('organizations')
    .where('archivedAt', 'is', null)
    .select(['id', 'name', 'domain'])
    .execute()
}

/** Load existing, non-archived projects as match candidates. */
export function loadProjectCandidates(databaseIdentity?: DatabaseIdentity): Promise<ProjectCandidate[]> {
  return (databaseIdentity ? dbForDatabase(databaseIdentity) : db)
    .selectFrom('projects')
    .where('archivedAt', 'is', null)
    .select(['id', 'name'])
    .execute()
}
