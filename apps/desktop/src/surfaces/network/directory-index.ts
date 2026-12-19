import type { DirectoryAffiliation, LinkedRecord } from '@local-brain/core'

/** Keep one primary company per person and one entry per person at each company. */
export function indexDirectory(affiliations: readonly DirectoryAffiliation[]): {
  companies: Map<string, string>
  members: Map<string, Set<string>>
  colleagues: Map<string, Map<string, LinkedRecord>>
} {
  const companies = new Map<string, string>()
  const members = new Map<string, Set<string>>()
  const colleagues = new Map<string, Map<string, LinkedRecord>>()

  for (const { personId, organizationId, organizationName, personName, title, isCurrent } of affiliations) {
    const people = members.get(organizationId) ?? new Set<string>()
    people.add(personId)
    members.set(organizationId, people)
    if (!isCurrent) continue
    if (!companies.has(personId)) companies.set(personId, organizationName)
    const current = colleagues.get(organizationId) ?? new Map<string, LinkedRecord>()
    if (!current.has(personId)) {
      current.set(personId, { kind: 'person', id: personId, title: personName, subtitle: title })
    }
    colleagues.set(organizationId, current)
  }
  return { companies, members, colleagues }
}
