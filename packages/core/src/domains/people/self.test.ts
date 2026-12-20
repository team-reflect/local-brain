import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../db/client'
import { isAppError } from '../../errors'
import { getBridge, setBridge } from '../../ipc/bridge'
import { ValidationError } from '../../validation'
import { getPerson, getSelf, listPersonEmails } from './getters'
import { createPerson } from './setters'
import { upsertSelfProfile } from './self'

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

describe('upsertSelfProfile (real SQLite)', () => {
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

  it('creates a self person with normalized deduped emails and profile chunks on a fresh DB', async () => {
    const id = await upsertSelfProfile({
      fullName: '  Maya   Chen  ',
      emails: ['  Maya@Example.ORG ', 'maya@example.org', '  ', 'maya@work.example.com'],
    })

    const self = await getSelf()
    expect(self?.id).toBe(id)
    expect(self?.isSelf).toBe(1)
    expect(self?.fullName).toBe('Maya Chen')
    expect(self?.primaryEmail).toBe('maya@example.org')

    const emails = await listPersonEmails(id)
    expect(
      emails.map((row) => ({
        email: row.email,
        normalizedEmail: row.normalizedEmail,
        isPrimary: row.isPrimary,
      })),
    ).toEqual([
      { email: 'maya@example.org', normalizedEmail: 'maya@example.org', isPrimary: 1 },
      { email: 'maya@work.example.com', normalizedEmail: 'maya@work.example.com', isPrimary: 0 },
    ])

    const chunks = await db
      .selectFrom('contentChunks')
      .select(['recordType', 'recordId', 'text'])
      .where('recordType', '=', 'person')
      .where('recordId', '=', id)
      .execute()
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks[0]?.text).toContain('Maya Chen')
  })

  it('creates a self person without emails when none are provided', async () => {
    const id = await upsertSelfProfile({ fullName: 'Ada Lovelace' })

    const self = await getSelf()
    expect(self?.id).toBe(id)
    expect(self?.isSelf).toBe(1)
    expect(self?.fullName).toBe('Ada Lovelace')
    expect(self?.primaryEmail).toBeNull()
    expect(await listPersonEmails(id)).toEqual([])
  })

  it('updates existing self, adds secondary emails, switches primary, and preserves unrelated handles', async () => {
    const originalId = await upsertSelfProfile({
      fullName: 'Maya',
      emails: ['personal@example.com', 'legacy@example.com'],
    })

    const updatedId = await upsertSelfProfile({
      fullName: 'Maya Chen',
      emails: ['Work@Example.COM', 'personal@example.com', 'work@example.com'],
    })

    expect(updatedId).toBe(originalId)

    const self = await getPerson(originalId)
    expect(self?.fullName).toBe('Maya Chen')
    expect(self?.primaryEmail).toBe('work@example.com')

    const emails = await listPersonEmails(originalId)
    expect(
      emails.map((row) => ({
        email: row.normalizedEmail,
        isPrimary: row.isPrimary,
      })),
    ).toEqual([
      { email: 'work@example.com', isPrimary: 1 },
      { email: 'legacy@example.com', isPrimary: 0 },
      { email: 'personal@example.com', isPrimary: 0 },
    ])

    // Promoting an already-existing secondary email to primary leaves all rows intact.
    await upsertSelfProfile({
      fullName: 'Maya Chen',
      emails: ['personal@example.com', 'work@example.com'],
    })
    const promoted = await listPersonEmails(originalId)
    expect(promoted.filter((row) => row.isPrimary === 1).map((row) => row.normalizedEmail)).toEqual(
      ['personal@example.com'],
    )
    expect(promoted).toHaveLength(3)
  })

  it('updates fullName without clearing existing primaryEmail or handles when emails are omitted', async () => {
    const id = await createPerson({
      fullName: 'Maya C',
      isSelf: 1,
      primaryEmail: 'existing@example.com',
    })

    const updatedId = await upsertSelfProfile({ fullName: 'Maya Chen' })
    expect(updatedId).toBe(id)

    const self = await getSelf()
    expect(self?.fullName).toBe('Maya Chen')
    expect(self?.primaryEmail).toBe('existing@example.com')
  })

  it('rejects a blank fullName with ValidationError before writing anything', async () => {
    await expect(upsertSelfProfile({ fullName: '   ', emails: ['a@b.com'] })).rejects.toThrow(
      ValidationError,
    )
    expect(await getSelf()).toBeUndefined()
  })

  it('rejects with a stale error when expectedIdentity no longer matches the active brain', async () => {
    let caught: unknown
    try {
      await upsertSelfProfile(
        { fullName: 'Maya Chen', emails: ['maya@example.org'] },
        { databasePath: '/other/brain.sqlite', generation: 99 },
      )
    } catch (error) {
      caught = error
    }

    expect(isAppError(caught)).toBe(true)
    if (isAppError(caught)) {
      expect(caught.kind).toBe('stale')
    }
    expect(await getSelf()).toBeUndefined()
  })

  it('clears primaryEmail and stored person_emails when emails is explicitly empty', async () => {
    const id = await upsertSelfProfile({
      fullName: 'Maya Chen',
      emails: ['maya@example.org', 'maya@work.example.com'],
    })

    await upsertSelfProfile({ fullName: 'Maya Chen', emails: [] })

    const self = await getSelf()
    expect(self?.id).toBe(id)
    expect(self?.primaryEmail).toBeNull()
    expect(await listPersonEmails(id)).toEqual([])
  })

  it('clears the primary flag on handles preserved by an empty selection', async () => {
    const fullName = 'Maya Chen'
    const id = await upsertSelfProfile({ fullName, emails: ['maya@example.org'] })
    await upsertSelfProfile({ fullName, emails: [], removeEmails: [] })
    expect((await getSelf())?.primaryEmail).toBeNull()
    expect(await listPersonEmails(id)).toMatchObject([{ email: 'maya@example.org', isPrimary: 0 }])
  })

  it('removes only reviewed addresses and promotes the remaining primary', async () => {
    const fullName = 'A. Example'
    const id = await upsertSelfProfile({ fullName, emails: ['typo@example.org', 'keep@example.org', 'new@example.org'] })
    await upsertSelfProfile({ fullName, emails: ['keep@example.org'], removeEmails: ['typo@example.org'] })
    const list = await listPersonEmails(id)
    expect(list.map((row) => row.normalizedEmail)).toEqual(['keep@example.org', 'new@example.org'])
    expect((await getSelf())?.primaryEmail).toBe('keep@example.org')
    expect(list.map((row) => row.isPrimary)).toEqual([1, 0])
  })

  it('serializes overlapping saves so a second save cannot read before the first commits', async () => {
    const id = await upsertSelfProfile({
      fullName: 'Maya Chen',
      emails: ['initial@example.org'],
    })

    const inner = getBridge()
    let pausedFirstBatch = false
    let firstBatchHandled = false
    const gate: { release: (() => void) | null } = { release: null }
    let queriesWhileFirstPaused = 0
    const firstBatchReached = new Promise<void>((resolve) => {
      setBridge({
        invoke: async (command, args) => {
          if (pausedFirstBatch && command === 'db_query') {
            queriesWhileFirstPaused += 1
          }
          if (command === 'db_batch' && !firstBatchHandled) {
            firstBatchHandled = true
            pausedFirstBatch = true
            resolve()
            await new Promise<void>((release) => {
              gate.release = release
            })
            pausedFirstBatch = false
          }
          return inner.invoke(command, args)
        },
      })
    })

    try {
      const firstSave = upsertSelfProfile({
        fullName: 'Maya Chen',
        emails: ['alpha@example.org', 'extra-one@example.org'],
      })

      await firstBatchReached

      const secondSave = upsertSelfProfile({
        fullName: 'Maya Chen',
        emails: ['beta@example.org', 'extra-two@example.org'],
      })

      await new Promise((resolve) => setTimeout(resolve, 15))
      expect(queriesWhileFirstPaused).toBe(0)

      gate.release?.()
      await Promise.all([firstSave, secondSave])
    } finally {
      setBridge(inner)
    }

    const self = await getSelf()
    const emails = await listPersonEmails(id)
    const primaryRows = emails.filter((row) => row.isPrimary === 1)

    expect(self?.primaryEmail).toBe('beta@example.org')
    expect(primaryRows).toHaveLength(1)
    expect(primaryRows[0]?.normalizedEmail).toBe(self?.primaryEmail)
    expect(emails.map((row) => row.normalizedEmail).sort()).toEqual([
      'alpha@example.org',
      'beta@example.org',
      'extra-one@example.org',
      'extra-two@example.org',
      'initial@example.org',
    ])
  })
})
