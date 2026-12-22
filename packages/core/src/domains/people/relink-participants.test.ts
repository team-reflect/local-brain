import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../db/client'
import { getPerson } from './getters'
import { upsertSelfProfile } from './self'
import { createPerson, updatePerson } from './setters'

interface SqliteDatabaseHandle {
  close: () => void
}

interface SqliteHarnessModule {
  freshDatabase: () => SqliteDatabaseHandle
  installSqliteBridge: (database: SqliteDatabaseHandle) => void
}

async function loadSqliteHarness(): Promise<SqliteHarnessModule> {
  const harnessPath: string = '../../db/sqlite-harness.mjs'
  return (await import(/* @vite-ignore */ harnessPath)) as SqliteHarnessModule
}

describe('person participant auto-relink (real SQLite)', () => {
  let database: SqliteDatabaseHandle | undefined

  beforeEach(async () => {
    const { freshDatabase, installSqliteBridge } = await loadSqliteHarness()
    database = freshDatabase()
    installSqliteBridge(database)
  })

  afterEach(() => {
    database?.close()
    database = undefined
  })

  it('createPerson relinks unresolved email and phone participants, dedupes per interaction, and updates recency', async () => {
    const otherId = await createPerson({ fullName: 'Other Owner', primaryEmail: 'other@example.com' })

    await db
      .insertInto('interactions')
      .values([
        { id: 'int-email', kind: 'email', title: 'Email thread', occurredAt: '2026-01-10T12:00:00Z' },
        { id: 'int-phone', kind: 'message', title: 'SMS thread', occurredAt: '2026-02-15T18:30:00Z' },
        { id: 'int-both', kind: 'email', title: 'Dual handle', occurredAt: '2026-01-20T09:00:00Z' },
        { id: 'int-owned', kind: 'email', title: 'Already owned', occurredAt: '2026-03-01T10:00:00Z' },
      ])
      .execute()

    await db
      .insertInto('interactionParticipants')
      .values([
        {
          id: 'ip-1',
          interactionId: 'int-email',
          personId: null,
          handle: 'ryan@weekend.fund',
          normalizedHandle: 'ryan@weekend.fund',
          role: 'from',
        },
        {
          id: 'ip-2',
          interactionId: 'int-phone',
          personId: null,
          handle: '+1 (541) 337-5742',
          normalizedHandle: '+15413375742',
          role: 'from',
        },
        {
          id: 'ip-3',
          interactionId: 'int-both',
          personId: null,
          handle: 'ryan@weekend.fund',
          normalizedHandle: 'ryan@weekend.fund',
          role: 'from',
        },
        {
          id: 'ip-4',
          interactionId: 'int-both',
          personId: null,
          handle: '+15413375742',
          normalizedHandle: '15413375742',
          role: 'to',
        },
        {
          id: 'ip-5',
          interactionId: 'int-owned',
          personId: otherId,
          handle: 'ryan@weekend.fund',
          normalizedHandle: 'ryan@weekend.fund',
          role: 'from',
        },
      ])
      .execute()

    const ryanId = await createPerson({
      fullName: 'Ryan Hoover',
      primaryEmail: 'Ryan@Weekend.Fund',
      primaryPhone: '+1 (541) 337-5742',
    })

    const linked = await db
      .selectFrom('interactionParticipants')
      .select(['interactionId', 'personId'])
      .where('personId', '=', ryanId)
      .orderBy('interactionId')
      .execute()
    expect(linked.map((row) => row.interactionId)).toEqual(['int-both', 'int-email', 'int-phone'])

    const intBothCount = await db
      .selectFrom('interactionParticipants')
      .select('id')
      .where('interactionId', '=', 'int-both')
      .execute()
    expect(intBothCount).toHaveLength(1)

    const ownedRow = await db
      .selectFrom('interactionParticipants')
      .select('personId')
      .where('id', '=', 'ip-5')
      .executeTakeFirst()
    expect(ownedRow?.personId).toBe(otherId)

    const ryan = await getPerson(ryanId)
    expect(ryan?.lastInteractionAt).toBe('2026-02-15T18:30:00Z')
  })

  it('updatePerson relinks unresolved participants when adding primaryEmail or primaryPhone and skips owned handles', async () => {
    await createPerson({ fullName: 'Existing Owner', primaryEmail: 'taken@example.com' })
    const chrisId = await createPerson({ fullName: 'Chris Howard' })

    await db
      .insertInto('interactions')
      .values([
        { id: 'int-1', kind: 'email', title: 'Intro', occurredAt: '2026-03-10T10:00:00Z' },
        { id: 'int-2', kind: 'message', title: 'Ping', occurredAt: '2026-03-12T11:00:00Z' },
        { id: 'int-taken', kind: 'email', title: 'Taken', occurredAt: '2026-03-15T11:00:00Z' },
      ])
      .execute()

    await db
      .insertInto('interactionParticipants')
      .values([
        {
          id: 'ip-1',
          interactionId: 'int-1',
          personId: null,
          handle: 'chris@ritualcapital.com',
          normalizedHandle: 'chris@ritualcapital.com',
          role: 'from',
        },
        {
          id: 'ip-2',
          interactionId: 'int-2',
          personId: null,
          handle: '+14155550199',
          normalizedHandle: '14155550199',
          role: 'from',
        },
        {
          id: 'ip-taken',
          interactionId: 'int-taken',
          personId: null,
          handle: 'taken@example.com',
          normalizedHandle: 'taken@example.com',
          role: 'from',
        },
      ])
      .execute()

    await updatePerson(chrisId, { primaryEmail: 'chris@ritualcapital.com' })
    expect((await getPerson(chrisId))?.lastInteractionAt).toBe('2026-03-10T10:00:00Z')

    await updatePerson(chrisId, { headline: 'Investor', primaryPhone: '+1 (415) 555-0199' })
    expect((await getPerson(chrisId))?.lastInteractionAt).toBe('2026-03-12T11:00:00Z')

    // Adding an email owned by another active person must not steal unresolved rows.
    const bystanderId = await createPerson({ fullName: 'Bystander', primaryEmail: 'taken@example.com' })
    const takenRow = await db
      .selectFrom('interactionParticipants')
      .select('personId')
      .where('id', '=', 'ip-taken')
      .executeTakeFirst()
    expect(takenRow?.personId).toBeNull()
    expect((await getPerson(bystanderId))?.lastInteractionAt).toBeNull()
  })

  it('updatePerson with a handle-only or profile patch on a missing person returns 0 and relinks nothing', async () => {
    await db
      .insertInto('interactions')
      .values({ id: 'int-missing', kind: 'message', title: 'Ping', occurredAt: '2026-03-12T11:00:00Z' })
      .execute()
    await db
      .insertInto('interactionParticipants')
      .values({
        id: 'ip-missing',
        interactionId: 'int-missing',
        personId: null,
        handle: 'nobody@example.com',
        normalizedHandle: 'nobody@example.com',
        role: 'from',
      })
      .execute()

    await expect(updatePerson('missing', { primaryEmail: 'nobody@example.com' })).resolves.toBe(0)
    await expect(
      updatePerson('missing', { headline: 'Ghost', primaryEmail: 'nobody@example.com' }),
    ).resolves.toBe(0)

    const row = await db
      .selectFrom('interactionParticipants')
      .select('personId')
      .where('id', '=', 'ip-missing')
      .executeTakeFirst()
    expect(row?.personId).toBeNull()
  })

  it('upsertSelfProfile relinks unresolved self email participants without setting self lastInteractionAt', async () => {
    await db
      .insertInto('interactions')
      .values({ id: 'int-self', kind: 'email', title: 'Sent', occurredAt: '2026-03-01T08:00:00Z' })
      .execute()
    await db
      .insertInto('interactionParticipants')
      .values({
        id: 'ip-self',
        interactionId: 'int-self',
        personId: null,
        handle: 'alex@maccaw.org',
        normalizedHandle: 'alex@maccaw.org',
        role: 'from',
      })
      .execute()

    const selfId = await upsertSelfProfile({
      fullName: 'Alex MacCaw',
      emails: ['alex@maccaw.org'],
    })

    const row = await db
      .selectFrom('interactionParticipants')
      .select('personId')
      .where('id', '=', 'ip-self')
      .executeTakeFirst()
    expect(row?.personId).toBe(selfId)
    const rawSelf = await db
      .selectFrom('people')
      .select('lastInteractionAt')
      .where('id', '=', selfId)
      .executeTakeFirst()
    expect(rawSelf?.lastInteractionAt).toBeNull()
  })

  it('ignores non-phone alphanumeric handles and falls back to raw handle when normalized_handle is null', async () => {
    await db
      .insertInto('interactions')
      .values([
        { id: 'int-alnum', kind: 'message', title: 'Account ID', occurredAt: '2026-03-01T08:00:00Z' },
        { id: 'int-raw-email', kind: 'email', title: 'Raw email', occurredAt: '2026-03-02T08:00:00Z' },
        { id: 'int-raw-phone', kind: 'message', title: 'Raw phone', occurredAt: '2026-03-03T08:00:00Z' },
      ])
      .execute()

    await db
      .insertInto('interactionParticipants')
      .values([
        {
          id: 'ip-alnum',
          interactionId: 'int-alnum',
          personId: null,
          handle: 'acct15413375742',
          normalizedHandle: 'acct15413375742',
          role: 'from',
        },
        {
          id: 'ip-raw-email',
          interactionId: 'int-raw-email',
          personId: null,
          displayName: 'Raw User',
          handle: '  Raw.User@Example.COM  ',
          normalizedHandle: null,
          role: 'from',
        },
        {
          id: 'ip-raw-phone',
          interactionId: 'int-raw-phone',
          personId: null,
          displayName: 'Raw User',
          handle: '+1 (541) 337-5742',
          normalizedHandle: null,
          role: 'from',
        },
      ])
      .execute()

    const personId = await createPerson({
      fullName: 'Raw Handle Person',
      primaryEmail: 'raw.user@example.com',
      primaryPhone: '+1 541-337-5742',
    })

    const rows = await db
      .selectFrom('interactionParticipants')
      .select(['id', 'personId'])
      .orderBy('id')
      .execute()
    expect(rows).toEqual([
      { id: 'ip-alnum', personId: null },
      { id: 'ip-raw-email', personId },
      { id: 'ip-raw-phone', personId },
    ])
    expect((await getPerson(personId))?.lastInteractionAt).toBe('2026-03-03T08:00:00Z')
    expect(await updatePerson('missing-id', { primaryEmail: 'nobody@example.com' })).toBe(0)
  })

  it('prefers an existing canonical row when a NULL-normalized duplicate shares the same interaction and role', async () => {
    await db
      .insertInto('interactions')
      .values({ id: 'int-dup-role', kind: 'email', title: 'Same role', occurredAt: '2026-03-04T09:00:00Z' })
      .execute()

    // Older row has NULL normalized_handle; newer row already holds the canonical normalized_handle
    // for the exact same (interaction_id, role). Updating the older row first would violate
    // idx_interaction_participants_handle_role.
    await db
      .insertInto('interactionParticipants')
      .values([
        {
          id: 'ip-a-older-raw',
          interactionId: 'int-dup-role',
          personId: null,
          displayName: 'Sam',
          handle: 'Sam@Example.com',
          normalizedHandle: null,
          role: 'from',
          createdAt: '2026-03-04T09:00:00Z',
        },
        {
          id: 'ip-b-canonical',
          interactionId: 'int-dup-role',
          personId: null,
          displayName: 'Sam',
          handle: 'sam@example.com',
          normalizedHandle: 'sam@example.com',
          role: 'from',
          createdAt: '2026-03-04T09:01:00Z',
        },
      ])
      .execute()

    const samId = await createPerson({
      fullName: 'Sam',
      primaryEmail: 'sam@example.com',
    })

    const remaining = await db
      .selectFrom('interactionParticipants')
      .select(['id', 'personId', 'normalizedHandle'])
      .where('interactionId', '=', 'int-dup-role')
      .execute()
    expect(remaining).toEqual([
      { id: 'ip-b-canonical', personId: samId, normalizedHandle: 'sam@example.com' },
    ])
    expect((await getPerson(samId))?.lastInteractionAt).toBe('2026-03-04T09:00:00Z')
  })

  it('links a legacy phone row whose canonical handle is already held by someone else', async () => {
    const otherId = await createPerson({ fullName: 'Other' })
    await db
      .insertInto('interactions')
      .values({ id: 'int-held', kind: 'message', title: 'Group', occurredAt: '2026-03-04T09:00:00Z' })
      .execute()
    const row = { interactionId: 'int-held', role: 'from' }
    await db
      .insertInto('interactionParticipants')
      .values([
        { ...row, id: 'ip-other', personId: otherId, handle: '15550100', normalizedHandle: '15550100' },
        { ...row, id: 'ip-legacy', personId: null, handle: '+1-555-0100', normalizedHandle: '+1-555-0100' },
      ])
      .execute()

    const id = await createPerson({ fullName: 'New', primaryPhone: '+1 555 0100' })

    expect(
      await db
        .selectFrom('interactionParticipants')
        .select(['id', 'personId', 'normalizedHandle'])
        .orderBy('id')
        .execute(),
    ).toEqual([
      { id: 'ip-legacy', personId: id, normalizedHandle: '+1-555-0100' },
      { id: 'ip-other', personId: otherId, normalizedHandle: '15550100' },
    ])
  })
})
