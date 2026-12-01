import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyExtraction,
  archivePerson,
  archiveProject,
  createDocument,
  createInteraction,
  createPerson,
  createProject,
  createTask,
  db,
  executeRaw,
  fitChatMessagesToContextWindow,
  getTask,
  listAssetLinkedRecords,
  listInteractionParticipants,
  listProjectSummaries,
  loadChatBrainOverview,
  newId,
  parseExtractionResult,
  retrieve,
  searchRecordCandidates,
  setBridge,
  updateDocument,
  updateTask,
} from '@local-brain/core'
import { recordSummary } from '../ai/chat/record-summaries.ts'
import { cleanMetadata } from '../ai/chat/record-summary-metadata.ts'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

let database

describe('Wave 1 core correctness and visibility regressions', () => {
  beforeEach(() => {
    database = freshDatabase()
    installSqliteBridge(database)
  })
  afterEach(() => setBridge({ invoke: () => Promise.reject(new Error('no bridge')) }))

  it('searchRecordCandidates preserves sort=recency across sources for non-empty queries', async () => {
    // Older exact title match vs newer non-exact title match in another source table.
    await createDocument({
      title: 'Apollo',
      bodyText: 'Old note about Apollo',
      occurredAt: '2025-01-01T00:00:00.000Z',
    })
    const newestInteractionId = await createInteraction({
      kind: 'meeting',
      title: 'Apollo launch review sync',
      bodyText: 'Fresh discussion about Apollo milestones',
      occurredAt: '2026-06-20T12:00:00.000Z',
    })

    const result = await searchRecordCandidates('Apollo', {
      mode: 'lexical',
      sort: 'recency',
      limit: 1,
    })
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]?.recordId).toBe(newestInteractionId)
  })

  it('applyExtraction deduplicates task personRefs/organizationRefs and indexes profile chunks', async () => {
    const docId = await createDocument({ title: 'Meeting', bodyText: 'Discuss with Ada at Acme' })
    const result = parseExtractionResult({
      people: [
        { ref: 'p1', fullName: '  Ada   Lovelace ', primaryEmail: 'ADA@ACME.COM' },
        { ref: 'p2', fullName: 'Ada Lovelace', primaryEmail: 'ada@acme.com' },
      ],
      organizations: [
        { ref: 'o1', name: '  Acme   Corp ', domain: 'https://www.Acme.com/' },
        { ref: 'o2', name: 'Acme Corp' },
      ],
      tasks: [
        {
          ref: 't1',
          title: 'Follow up with Ada and Acme',
          personRefs: ['p1', 'p2'],
          organizationRefs: ['o1', 'o2'],
        },
      ],
    })

    const summary = await applyExtraction({ recordType: 'document', recordId: docId }, result)
    expect(summary.people.created).toBe(1)
    expect(summary.organizations.created).toBe(1)
    expect(summary.tasks.created).toBe(1)

    const profileChunks = await db
      .selectFrom('contentChunks')
      .select(['recordType', 'text'])
      .where('recordType', 'in', ['person', 'organization'])
      .execute()
    expect(profileChunks).toHaveLength(2)
  })

  it('updateTask stamps and clears completedAt across status transitions unless explicitly provided', async () => {
    const taskId = await createTask({ title: 'Ship fix', status: 'open' })
    await updateTask(taskId, { status: 'done' })
    const doneTask = await getTask(taskId)
    expect(doneTask?.status).toBe('done')
    expect(doneTask?.completedAt).not.toBeNull()

    await updateTask(taskId, { status: 'open' })
    const reopened = await getTask(taskId)
    expect(reopened?.status).toBe('open')
    expect(reopened?.completedAt).toBeNull()

    const explicitTs = '2026-05-01T08:00:00.000Z'
    await updateTask(taskId, { status: 'done', completedAt: explicitTs })
    const explicit = await getTask(taskId)
    expect(explicit?.completedAt).toBe(explicitTs)
  })

  it('listAssetLinkedRecords excludes archived target records and listInteractionParticipants excludes archived people', async () => {
    const activePerson = await createPerson({ fullName: 'Active Person' })
    const archivedPerson = await createPerson({ fullName: 'Archived Person' })
    const interactionId = await createInteraction({ kind: 'meeting', title: 'Sync' }, [
      { personId: activePerson },
      { personId: archivedPerson },
    ])
    const assetId = newId()
    await executeRaw(
      "INSERT INTO assets (id, byte_size, content_hash, storage_path) VALUES (?, 10, 'h1', 'a.txt')",
      [assetId],
    )
    await executeRaw(
      "INSERT INTO asset_links (id, asset_id, record_type, record_id) VALUES (?, ?, 'person', ?), (?, ?, 'person', ?)",
      [newId(), assetId, activePerson, newId(), assetId, archivedPerson],
    )

    await archivePerson(archivedPerson)

    const linked = await listAssetLinkedRecords(assetId)
    expect(linked.map((r) => r.id)).toEqual([activePerson])

    const participants = await listInteractionParticipants(interactionId)
    expect(participants.map((p) => p.id)).toEqual([activePerson])
  })

  it('listProjectSummaries counts blocked tasks in waitingTaskCount', async () => {
    const projectId = await createProject({ name: 'Alpha', status: 'active' })
    await createTask({ title: 'Open task', status: 'open', projectId })
    await createTask({ title: 'Waiting task', status: 'waiting', projectId })
    await createTask({ title: 'Blocked task', status: 'blocked', projectId })
    await createTask({ title: 'Done task', status: 'done', projectId })

    const summaries = await listProjectSummaries()
    const alpha = summaries.find((project) => project.id === projectId)
    expect(alpha).toMatchObject({
      openTaskCount: 1,
      waitingTaskCount: 2,
      doneTaskCount: 1,
    })
  })

  it('hides archived-subject/source extracted facts, archived-anchor ai_notes, and archived taggings', async () => {
    const projectId = await createProject({ name: 'Secret Project' })
    const factId = newId()
    const noteId = newId()
    const tagId = newId()
    await executeRaw(
      "INSERT INTO extracted_facts (id, subject_type, subject_id, key, value_text) VALUES (?, 'project', ?, 'budget', '100k')",
      [factId, projectId],
    )
    await executeRaw(
      "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text) VALUES (?, 'extracted_fact', ?, 0, 'uniquetokenfactbudget 100k')",
      [newId(), factId],
    )
    await executeRaw(
      "INSERT INTO ai_notes (id, subject_type, subject_id, title, content) VALUES (?, 'project', ?, 'Note', 'Summary')",
      [noteId, projectId],
    )
    await executeRaw("INSERT INTO tags (id, name, slug) VALUES (?, 'Secret', 'secret')", [tagId])
    await executeRaw(
      "INSERT INTO taggings (id, tag_id, record_type, record_id) VALUES (?, ?, 'project', ?)",
      [newId(), tagId, projectId],
    )

    expect(await recordSummary('extracted_fact', factId)).toBeDefined()
    expect((await retrieve('uniquetokenfactbudget', { mode: 'lexical' })).chunks).toHaveLength(1)

    await archiveProject(projectId)

    expect(await recordSummary('extracted_fact', factId)).toBeUndefined()
    expect((await retrieve('uniquetokenfactbudget', { mode: 'lexical' })).chunks).toHaveLength(0)

    const overview = await loadChatBrainOverview()
    expect(overview.recordCounts.extracted_fact ?? 0).toBe(0)
    expect(overview.recordCounts.ai_note ?? 0).toBe(0)
    expect(overview.tags).toHaveLength(0)
  })

  it('cleanMetadata does not spend budget on omitted null/undefined keys', () => {
    const sparse = {}
    for (let i = 0; i < 400; i += 1) {
      sparse[`very_long_unused_key_name_${i}`] = null
    }
    sparse.actual = 'preserved value'
    expect(cleanMetadata(sparse)).toEqual({ actual: 'preserved value' })
  })

  it('updateDocument returns 0 early when target does not exist without issuing db_execute', async () => {
    const commands = []
    setBridge({
      invoke(command) {
        commands.push(command)
        if (command === 'active_database_identity') {
          return Promise.resolve({ databasePath: '/test/brain.sqlite', generation: 1 })
        }
        if (command === 'db_query') return Promise.resolve([])
        return Promise.resolve(0)
      },
    })

    const affected = await updateDocument('missing-doc', { bodyText: 'new text' })
    expect(affected).toBe(0)
    expect(commands).not.toContain('db_execute')
  })

  it('fitChatMessagesToContextWindow strips matching tool-approval-response when dropping a tool exchange', () => {
    const messages = [
      { role: 'user', content: 'Please create the task' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'tc-1', toolName: 'create_task', input: { title: 'A'.repeat(2000) } },
          { type: 'tool-approval-request', approvalId: 'ap-1', toolCallId: 'tc-1' },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'ap-1', approved: true },
          { type: 'tool-result', toolCallId: 'tc-1', toolName: 'create_task', output: { type: 'text', value: 'ok' } },
        ],
      },
      { role: 'assistant', content: 'Done.' },
    ]

    // Tight budget forces removing the large paired tool exchange while keeping user + final answer.
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: 72_200,
      systemPrompt: 'sys',
    })
    const remainingParts = fitted.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    expect(remainingParts.some((p) => p.type === 'tool-approval-request')).toBe(false)
    expect(remainingParts.some((p) => p.type === 'tool-approval-response')).toBe(false)
  })
})
