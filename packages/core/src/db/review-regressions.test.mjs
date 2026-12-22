// Real-SQLite regressions where a fix met older data: shared handles, partial
// dates, roles without an affiliation, and undated records.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  applyExtraction,
  archiveInteraction,
  createInteraction,
  createOrganization,
  createPerson,
  getPerson,
  listInteractions,
  parseExtractionResult,
  searchRecordCandidates,
  updatePerson,
} from '@local-brain/core'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

let sqlite
beforeEach(() => {
  sqlite = freshDatabase()
  installSqliteBridge(sqlite)
})

const all = (query) => sqlite.prepare(query).all().map((row) => ({ ...row }))

it('correcting an email does not leave someone else’s address behind', async () => {
  await createPerson({ fullName: 'Bob', primaryEmail: 'bob@x.com' })
  const annId = await createPerson({ fullName: 'Ann', primaryEmail: 'bob@x.com' })
  await updatePerson(annId, { primaryEmail: 'ann@x.com' })

  expect(
    all(`SELECT p.full_name AS name, e.normalized_email AS email
         FROM person_emails e JOIN people p ON p.id = e.person_id ORDER BY name`),
  ).toEqual([
    { name: 'Ann', email: 'ann@x.com' },
    { name: 'Bob', email: 'bob@x.com' },
  ])
})

it('keeps interactions whose stored date SQLite cannot parse in full', async () => {
  const personId = await createPerson({ fullName: 'Zed' })
  const dates = ['2026-10-01T10:00:00+0000', '2026-09', '2025']
  for (const [index, occurredAt] of dates.entries()) {
    sqlite.prepare('INSERT INTO interactions (id, occurred_at) VALUES (?, ?)').run(`i${index}`, occurredAt)
    sqlite
      .prepare('INSERT INTO interaction_participants (id, interaction_id, person_id) VALUES (?, ?, ?)')
      .run(`p${index}`, `i${index}`, personId)
  }
  const asOf = '2026-12-01T00:00:00Z'
  const past = await listInteractions({ timeframe: 'past', asOf })
  expect(past.map((row) => row.occurredAt)).toEqual(dates)
  expect((await getPerson(personId, { asOf })).lastSeenAt).toBe(dates[0])
})

it('stores the same recency as the CLI when only an undated interaction is left', async () => {
  const personId = await createPerson({ fullName: 'Zed' })
  await createInteraction({ kind: 'note', title: 'Undated' }, [{ personId }])
  const dated = await createInteraction(
    { kind: 'note', title: 'Dated', occurredAt: '2020-01-01T00:00:00Z' },
    [{ personId }],
  )
  await archiveInteraction(dated)

  const [{ createdAt }] = all("SELECT created_at AS createdAt FROM interactions WHERE title = 'Undated'")
  expect(all('SELECT last_interaction_at AS at FROM people')).toEqual([{ at: createdAt }])
})

describe('extracted jobs', () => {
  async function applyJob(affiliation) {
    const recordId = await createInteraction({ kind: 'note', title: 'Note', bodyText: 'About Ann' })
    await applyExtraction(
      { recordType: 'interaction', recordId },
      parseExtractionResult({
        people: [{ ref: 'p', fullName: 'Ann Lee' }],
        organizations: [{ ref: 'o', name: 'Acme' }],
        affiliations: [{ personRef: 'p', organizationRef: 'o', ...affiliation }],
      }),
    )
  }
  const role = () =>
    all(`SELECT o.name AS org, p.current_title AS title, p.seniority
         FROM people p LEFT JOIN organizations o ON o.id = p.current_organization_id`)

  it('records a new title at a known employer instead of reviving an old one', async () => {
    const annId = await createPerson({ fullName: 'Ann Lee' })
    const acmeId = await createOrganization({ name: 'Acme' })
    const globexId = await createOrganization({ name: 'Globex' })
    const insert = sqlite.prepare(
      'INSERT INTO affiliations (id, person_id, organization_id, title, is_current) VALUES (?, ?, ?, ?, ?)',
    )
    insert.run('a1', annId, acmeId, 'Engineer', 0)
    insert.run('a2', annId, globexId, 'VP', 1)

    await applyJob({ title: 'CTO', isCurrent: true })
    expect(role()).toEqual([{ org: 'Acme', title: 'CTO', seniority: null }])
    expect(all('SELECT title, is_current AS current FROM affiliations ORDER BY title')).toEqual([
      { title: 'CTO', current: 1 },
      { title: 'Engineer', current: 0 },
      { title: 'VP', current: 0 },
    ])
  })

  it('carries a known role onto the employer it belongs to', async () => {
    await createPerson({ fullName: 'Ann Lee', currentTitle: 'CTO', seniority: 'exec' })
    await applyJob({})
    expect(role()).toEqual([{ org: 'Acme', title: 'CTO', seniority: 'exec' }])
  })

  it('leaves a known role alone when the stated job is a different one', async () => {
    await createPerson({ fullName: 'Ann Lee', currentTitle: 'CTO', seniority: 'exec' })
    await applyJob({ title: 'Intern' })
    expect(role()).toEqual([{ org: null, title: 'CTO', seniority: 'exec' }])
  })
})

describe('record search', () => {
  it('filters an unplanned task by the instant it changed, not its UTC day', async () => {
    sqlite.exec(
      "INSERT INTO tasks (id, title, updated_at) VALUES ('t', 'Call dentist', '2026-12-23T02:00:00.000Z')",
    )
    // 22 December in Los Angeles.
    const { candidates } = await searchRecordCandidates('dentist', {
      after: '2026-12-22T08:00:00.000Z',
      before: '2026-12-23T07:59:59.999Z',
      afterDay: '2026-12-22',
      beforeDay: '2026-12-22',
    })
    expect(candidates).toHaveLength(1)
  })

  it('accepts a very long word', async () => {
    await createPerson({ fullName: 'Ann' })
    await expect(searchRecordCandidates('a'.repeat(1_500))).resolves.toBeDefined()
  })
})
