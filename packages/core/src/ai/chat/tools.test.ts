import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ZodType } from 'zod'
import { buildChatTools, executeChatWriteTool } from './tools'

const coreMocks = vi.hoisted(() => ({
  assertActiveDatabaseIdentity: vi.fn(),
  completeTask: vi.fn(),
  createInteraction: vi.fn(),
  createMemory: vi.fn(),
  createOrganization: vi.fn(),
  createPerson: vi.fn(),
  createProject: vi.fn(),
  createTask: vi.fn(),
  findIntroPaths: vi.fn(),
  getChatRecords: vi.fn(),
  listChatTasks: vi.fn(),
  listProjects: vi.fn(),
  readChatCalendarEvents: vi.fn(),
  searchRecordCandidates: vi.fn(),
  updateMemory: vi.fn(),
  updateOrganization: vi.fn(),
  updatePerson: vi.fn(),
  updateProject: vi.fn(),
  updateTask: vi.fn(),
  upsertPersonRelationship: vi.fn(),
}))

vi.mock('ai', () => ({
  tool: (definition: unknown) => definition,
}))

vi.mock('../../retrieval/retrieve', () => ({
  RETRIEVABLE_SOURCE_KINDS: [
    'person',
    'organization',
    'organization_profile',
    'project',
    'task',
    'document',
    'interaction',
    'interaction_transcript',
    'ai_note',
    'extracted_fact',
    'memory',
    'asset',
  ],
}))

vi.mock('../../retrieval/record-candidates', () => ({
  searchRecordCandidates: coreMocks.searchRecordCandidates,
}))

vi.mock('../../db/identity', () => ({
  assertActiveDatabaseIdentity: coreMocks.assertActiveDatabaseIdentity,
}))

vi.mock('./task-browser', () => ({
  listChatTasks: coreMocks.listChatTasks,
}))

vi.mock('./calendar-reader', () => ({
  DEFAULT_CHAT_CALENDAR_LIMIT: 30,
  MAX_CHAT_CALENDAR_LIMIT: 50,
  readChatCalendarEvents: coreMocks.readChatCalendarEvents,
}))

vi.mock('../../domains/projects/getters', () => ({
  listProjects: coreMocks.listProjects,
}))

vi.mock('../../domains/relationships/intros', () => ({
  findIntroPaths: coreMocks.findIntroPaths,
}))

vi.mock('../../domains/relationships/setters', () => ({
  upsertPersonRelationship: coreMocks.upsertPersonRelationship,
}))

vi.mock('./record-details', () => ({
  DEFAULT_RECORD_DETAIL_CHARS: 4000,
  DEFAULT_RECORD_DETAIL_TOTAL_CHARS: 24000,
  MAX_RECORD_DETAIL_CHARS: 12000,
  MAX_RECORD_DETAIL_TOTAL_CHARS: 32000,
  getChatRecords: coreMocks.getChatRecords,
}))

vi.mock('../../domains/people/setters', () => ({
  createPerson: coreMocks.createPerson,
  updatePerson: coreMocks.updatePerson,
}))

vi.mock('../../domains/organizations/setters', () => ({
  createOrganization: coreMocks.createOrganization,
  updateOrganization: coreMocks.updateOrganization,
}))

vi.mock('../../domains/projects/setters', () => ({
  createProject: coreMocks.createProject,
  updateProject: coreMocks.updateProject,
}))

vi.mock('../../domains/tasks/setters', () => ({
  completeTask: coreMocks.completeTask,
  createTask: coreMocks.createTask,
  updateTask: coreMocks.updateTask,
}))

vi.mock('../../domains/interactions/setters', () => ({
  createInteraction: coreMocks.createInteraction,
}))

vi.mock('../../domains/memories/setters', () => ({
  createMemory: coreMocks.createMemory,
  updateMemory: coreMocks.updateMemory,
}))

interface TestTool {
  description: string
  inputSchema: ZodType<Record<string, unknown>>
  needsApproval?: boolean
  execute: (input: Record<string, unknown>) => Promise<unknown>
}

function chatTools(): Record<string, TestTool> {
  return buildChatTools() as unknown as Record<string, TestTool>
}

function factualChatTools(): Record<string, TestTool> {
  return buildChatTools({
    recordDetailBudget: { maxCalls: 1, maxRecords: 6, maxTotalChars: 24000 },
  }) as unknown as Record<string, TestTool>
}

function toolByName(tools: Record<string, TestTool>, name: string): TestTool {
  const found = tools[name]
  if (!found) throw new Error(`missing tool: ${name}`)
  return found
}

describe('buildChatTools', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    coreMocks.assertActiveDatabaseIdentity.mockResolvedValue(undefined)
  })

  it('discards a read result when the active brain switches during the tool', async () => {
    const stale = {
      kind: 'stale',
      message: 'The active brain changed while this operation was in flight.',
    }
    coreMocks.searchRecordCandidates.mockResolvedValue({
      candidates: [{
        recordType: 'document',
        recordId: 'private-b-record',
        recordRef: 'document:private-b-record',
        title: 'Must not escape',
        date: null,
        evidence: [],
        matchReasons: ['title'],
      }],
      semanticAvailable: false,
    })
    coreMocks.assertActiveDatabaseIdentity
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(stale)
    const tools = buildChatTools({
      databaseIdentity: { databasePath: '/brain-a/brain.sqlite', generation: 7 },
    }) as unknown as Record<string, TestTool>

    await expect(toolByName(tools, 'search_records').execute({ query: 'private' })).rejects.toEqual(
      stale,
    )
    expect(coreMocks.assertActiveDatabaseIdentity).toHaveBeenCalledTimes(2)
  })

  it('keeps read tools executable without approval', async () => {
    coreMocks.searchRecordCandidates.mockResolvedValue({
      candidates: [
        {
          recordType: 'interaction',
          recordId: 'i1',
          recordRef: 'interaction:i1',
          title: 'Sync',
          date: null,
          evidence: [{ chunkId: 'chunk-1', chunkIndex: 0, snippet: 'budget' }],
          matchReasons: ['title'],
        },
      ],
      semanticAvailable: true,
    })
    coreMocks.listProjects.mockResolvedValue([
      {
        id: 'p1',
        name: 'Atlas',
        status: 'active',
        summary: null,
        targetDate: null,
        completedOn: null,
        updatedAt: '2026-06-19T00:00:00.000Z',
      },
    ])
    coreMocks.listChatTasks.mockResolvedValue([
      {
        recordType: 'task',
        recordId: 'task-1',
        recordRef: 'task:task-1',
        title: 'Send budget',
        date: '2026-06-20',
        status: 'open',
      },
    ])
    coreMocks.getChatRecords.mockResolvedValue([
      {
        recordType: 'interaction',
        recordId: 'i1',
        recordRef: 'interaction:i1',
        found: true,
        title: 'Sync',
        date: null,
        metadata: {},
        chunks: [],
        truncated: false,
      },
    ])
    coreMocks.readChatCalendarEvents.mockResolvedValue({
      calendarSource: 'eventkit',
      after: '2026-06-19',
      before: '2026-07-03',
      count: 1,
      events: [
        {
          title: 'Product Sync',
          startsAt: '2026-06-20T10:00:00-05:00',
          endsAt: '2026-06-20T10:45:00-05:00',
          allDay: false,
          calendarTitle: 'Work',
          displayLocation: null,
          meetingUrl: 'https://meet.google.com/abc-defg-hij',
          organizer: null,
          attendees: [],
          cleanNotes: null,
        },
      ],
    })

    const tools = chatTools()
    const searchRecords = toolByName(tools, 'search_records')
    const browseRecords = toolByName(tools, 'browse_records')
    const getRecords = toolByName(tools, 'get_records')
    const listTasks = toolByName(tools, 'list_tasks')
    const listProjectsTool = toolByName(tools, 'list_projects')
    const getCalendarEvents = toolByName(tools, 'get_calendar_events')
    const searchOutput = await searchRecords.execute(searchRecords.inputSchema.parse({ query: 'budget' }))
    const browseOutput = await browseRecords.execute(
      browseRecords.inputSchema.parse({ recordTypes: ['interaction'] }),
    )
    const recordsOutput = await getRecords.execute(
      getRecords.inputSchema.parse({ records: [{ recordType: 'interaction', recordId: 'i1' }] }),
    )
    const tasksOutput = await listTasks.execute(listTasks.inputSchema.parse({ statuses: ['open'] }))
    const projectsOutput = await listProjectsTool.execute(listProjectsTool.inputSchema.parse({ status: 'active' }))
    const calendarOutput = await getCalendarEvents.execute(
      getCalendarEvents.inputSchema.parse({ after: '2026-06-19', query: 'Sync', limit: 10 }),
    )

    for (const tool of [
      searchRecords,
      browseRecords,
      getRecords,
      listTasks,
      listProjectsTool,
      getCalendarEvents,
    ]) {
      expect(tool.needsApproval).toBeUndefined()
    }
    expect(searchOutput).toMatchObject({ count: 1, semanticAvailable: true })
    expect(browseOutput).toMatchObject({ count: 1 })
    expect(coreMocks.searchRecordCandidates).toHaveBeenCalledWith(
      'budget',
      expect.objectContaining({ mode: 'hybrid', sort: 'relevance' }),
    )
    expect(recordsOutput).toMatchObject({ count: 1 })
    expect(tasksOutput).toMatchObject({
      count: 1,
      records: [expect.objectContaining({ recordRef: 'task:task-1' })],
    })
    expect(projectsOutput).toMatchObject({
      count: 1,
      records: [expect.objectContaining({ recordRef: 'project:p1' })],
    })
    expect(calendarOutput).toMatchObject({
      calendarSource: 'eventkit',
      count: 1,
    })
    expect(coreMocks.readChatCalendarEvents).toHaveBeenCalledWith({
      after: '2026-06-19',
      query: 'Sync',
      limit: 10,
    })
  })

  it('guards get_calendar_events with active database identity, bounds limit, and does not consume discovery budget', async () => {
    coreMocks.searchRecordCandidates.mockResolvedValue({ candidates: [], semanticAvailable: true })
    coreMocks.readChatCalendarEvents.mockResolvedValue({
      calendarSource: 'database',
      after: '2026-06-19',
      before: '2026-06-26',
      count: 0,
      events: [],
    })

    const tools = buildChatTools({
      databaseIdentity: { databasePath: '/brain-a/brain.sqlite', generation: 3 },
    }) as unknown as Record<string, TestTool>
    const getCalendarEvents = toolByName(tools, 'get_calendar_events')
    const searchRecords = toolByName(tools, 'search_records')

    expect(() => getCalendarEvents.inputSchema.parse({ limit: 0 })).toThrow()
    expect(() => getCalendarEvents.inputSchema.parse({ limit: 51 })).toThrow()

    await getCalendarEvents.execute(
      getCalendarEvents.inputSchema.parse({
        after: '  2026-06-19  ',
        before: '   ',
        query: '  Sarah  ',
      }),
    )
    expect(coreMocks.assertActiveDatabaseIdentity).toHaveBeenCalledTimes(2)
    expect(coreMocks.readChatCalendarEvents).toHaveBeenCalledWith({
      after: '2026-06-19',
      query: 'Sarah',
      databaseIdentity: { databasePath: '/brain-a/brain.sqlite', generation: 3 },
    })

    // Both search/browse discovery calls remain available in the same turn.
    await searchRecords.execute(searchRecords.inputSchema.parse({ query: 'Sarah' }))
    await searchRecords.execute(searchRecords.inputSchema.parse({ query: 'roadmap' }))
    expect(coreMocks.searchRecordCandidates).toHaveBeenCalledTimes(2)
  })

  it('combines topic search with relationship, type, kind, and date filters', async () => {
    coreMocks.searchRecordCandidates.mockResolvedValue({
      candidates: [
        {
          recordType: 'interaction',
          recordId: 'i1',
          recordRef: 'interaction:i1',
          title: 'Budget email',
          date: '2026-06-18T00:00:00.000Z',
          evidence: [{ chunkId: 'chunk-1', chunkIndex: 0, snippet: 'budget' }],
          matchReasons: ['chunk'],
        },
      ],
      semanticAvailable: true,
    })
    const searchRecords = toolByName(chatTools(), 'search_records')

    const output = await searchRecords.execute(
      searchRecords.inputSchema.parse({
        query: 'pricing',
        recordTypes: ['interaction'],
        kinds: ['email'],
        after: '2026-06-07T00:00:00.000Z',
        relatedTo: [{ recordType: 'person', recordId: 'person-jordan' }],
      }),
    )

    expect(coreMocks.searchRecordCandidates).toHaveBeenCalledWith('pricing', {
      mode: 'hybrid',
      sort: 'relevance',
      limit: 12,
      recordTypes: ['interaction'],
      kinds: ['email'],
      after: '2026-06-07T00:00:00.000Z',
      relatedTo: [{ recordType: 'person', recordId: 'person-jordan' }],
    })
    expect(output).toMatchObject({
      count: 1,
      records: [expect.objectContaining({
        recordRef: 'interaction:i1',
        evidence: [expect.objectContaining({ chunkId: 'chunk-1' })],
      })],
    })
  })

  it('uses queryless recency browse and rejects an unconstrained browse', async () => {
    coreMocks.searchRecordCandidates.mockResolvedValue({ candidates: [], semanticAvailable: false })
    const browseRecords = toolByName(chatTools(), 'browse_records')

    await browseRecords.execute(
      browseRecords.inputSchema.parse({
        recordTypes: ['interaction'],
        kinds: ['email'],
        after: '2026-06-01',
        limit: 16,
      }),
    )

    expect(coreMocks.searchRecordCandidates).toHaveBeenCalledWith('', {
      mode: 'hybrid',
      sort: 'recency',
      limit: 16,
      recordTypes: ['interaction'],
      kinds: ['email'],
      after: new Date(2026, 5, 1).toISOString(),
      afterDay: '2026-06-01',
    })
    await expect(browseRecords.execute(browseRecords.inputSchema.parse({}))).rejects.toThrow(
      /Choose at least one browse filter/,
    )
    expect(() => browseRecords.inputSchema.parse({ recordTypes: ['interaction'], limit: 17 })).toThrow()
  })

  it('expands date-only bounds to the local day and rewrites offset timestamps as UTC', async () => {
    coreMocks.searchRecordCandidates.mockResolvedValue({ candidates: [], semanticAvailable: false })
    const browseRecords = toolByName(chatTools(), 'browse_records')

    await browseRecords.execute(
      browseRecords.inputSchema.parse({ after: '2026-12-21', before: '2026-12-21' }),
    )
    expect(coreMocks.searchRecordCandidates).toHaveBeenLastCalledWith(
      '',
      expect.objectContaining({
        after: new Date(2026, 11, 21).toISOString(),
        afterDay: '2026-12-21',
        before: new Date(2026, 11, 21, 23, 59, 59, 999).toISOString(),
        beforeDay: '2026-12-21',
      }),
    )

    await browseRecords.execute(
      browseRecords.inputSchema.parse({ after: '2026-12-21T18:00:00-08:00' }),
    )
    const options = coreMocks.searchRecordCandidates.mock.lastCall?.[1]
    expect(options).toMatchObject({ after: '2026-12-22T02:00:00.000Z' })
    expect(options).not.toHaveProperty('afterDay')
  })

  it('treats a blank project status as no filter', async () => {
    coreMocks.listProjects.mockResolvedValue([])
    const listProjects = toolByName(chatTools(), 'list_projects')

    await listProjects.execute(listProjects.inputSchema.parse({ status: ' ' }))
    expect(coreMocks.listProjects).toHaveBeenCalledWith({ activeOnly: true, limit: 30 })
  })

  it('caps search and browse to two discovery calls per turn', async () => {
    coreMocks.searchRecordCandidates.mockResolvedValue({ candidates: [], semanticAvailable: true })
    const tools = chatTools()
    const searchRecords = toolByName(tools, 'search_records')
    const browseRecords = toolByName(tools, 'browse_records')

    await searchRecords.execute(searchRecords.inputSchema.parse({ query: 'mortgage' }))
    await browseRecords.execute(
      browseRecords.inputSchema.parse({ recordTypes: ['interaction'] }),
    )

    await expect(
      searchRecords.execute(searchRecords.inputSchema.parse({ query: 'home loan' })),
    ).rejects.toThrow(/already used its two discovery calls/)
    expect(coreMocks.searchRecordCandidates).toHaveBeenCalledTimes(2)
    expect(() => searchRecords.inputSchema.parse({ query: 'mortgage', limit: 17 })).toThrow()
  })

  it('keeps retrieval mode and sort out of the model-selectable search contract', async () => {
    coreMocks.searchRecordCandidates.mockResolvedValue({ candidates: [], semanticAvailable: true })
    const searchRecords = toolByName(chatTools(), 'search_records')

    const parsed = searchRecords.inputSchema.parse({
      query: '01ABC exact phrase',
      mode: 'lexical',
      sort: 'recency',
    })
    await searchRecords.execute(parsed)

    expect(parsed).not.toHaveProperty('mode')
    expect(parsed).not.toHaveProperty('sort')
    expect(coreMocks.searchRecordCandidates).toHaveBeenCalledWith(
      '01ABC exact phrase',
      expect.objectContaining({ mode: 'hybrid', sort: 'relevance' }),
    )
  })

  it('passes searchable kinds through get_records with chunk focus and bounded call budget', async () => {
    coreMocks.getChatRecords.mockResolvedValue([])
    const getRecords = toolByName(chatTools(), 'get_records')
    const recordTypes = [
      'person',
      'organization',
      'organization_profile',
      'project',
      'task',
      'document',
      'interaction',
      'interaction_transcript',
      'ai_note',
      'extracted_fact',
      'memory',
      'asset',
    ]
    const records = recordTypes.map((recordType, index) => ({
      recordType,
      recordId: `record-${index}`,
      chunkIds: [`chunk-${index}`],
    }))

    for (const record of records) {
      expect(() => getRecords.inputSchema.parse({ records: [record] })).not.toThrow()
    }

    await getRecords.execute(getRecords.inputSchema.parse({
      records: records.slice(0, 10),
      maxCharsPerRecord: 12000,
      maxTotalChars: 32000,
    }))

    expect(coreMocks.getChatRecords).toHaveBeenCalledWith(
      records.slice(0, 10),
      { maxCharsPerRecord: 12000, maxTotalChars: 32000 },
    )
    expect(() => getRecords.inputSchema.parse({ records })).toThrow()
    expect(() =>
      getRecords.inputSchema.parse({
        records: [{ recordType: 'interaction', recordId: 'i1', chunkIds: ['a', 'b', 'c', 'd', 'e', 'f'] }],
      }),
    ).toThrow()
    expect(() =>
      getRecords.inputSchema.parse({
        records: [{ recordType: 'interaction', recordId: 'i1' }],
        maxCharsPerRecord: 12001,
      }),
    ).toThrow()
    expect(() =>
      getRecords.inputSchema.parse({
        records: [{ recordType: 'interaction', recordId: 'i1' }],
        maxTotalChars: 32001,
      }),
    ).toThrow()
  })

  it('allows only one bounded record-detail batch per turn', async () => {
    coreMocks.getChatRecords.mockResolvedValue([])
    const getRecords = toolByName(factualChatTools(), 'get_records')
    const first = getRecords.inputSchema.parse({
      records: [{ recordType: 'interaction', recordId: 'first' }],
    })
    const second = getRecords.inputSchema.parse({
      records: [{ recordType: 'interaction', recordId: 'second' }],
    })

    const firstResult = getRecords.execute(first)
    await expect(getRecords.execute(second)).rejects.toThrow(
      /already loaded its record-detail batch/,
    )
    await expect(firstResult).resolves.toMatchObject({ count: 0 })

    expect(coreMocks.getChatRecords).toHaveBeenCalledTimes(1)
    expect(coreMocks.getChatRecords).toHaveBeenCalledWith(
      [expect.objectContaining({ recordId: 'first' })],
      { maxTotalChars: 24000 },
    )
  })

  it('bounds factual detail batches to six unique records and 24k characters', async () => {
    coreMocks.getChatRecords.mockResolvedValue([])
    const getRecords = toolByName(factualChatTools(), 'get_records')
    const sixRecords = Array.from({ length: 6 }, (_, index) => ({
      recordType: 'interaction',
      recordId: `record-${index}`,
    }))

    expect(() => getRecords.inputSchema.parse({ records: sixRecords })).not.toThrow()
    expect(() => getRecords.inputSchema.parse({
      records: [...sixRecords, { recordType: 'interaction', recordId: 'record-6' }],
    })).toThrow()
    expect(() => getRecords.inputSchema.parse({
      records: [sixRecords[0], sixRecords[0]],
    })).toThrow(/Each record may be loaded only once/)
    expect(() => getRecords.inputSchema.parse({
      records: [sixRecords[0]],
      maxTotalChars: 24001,
    })).toThrow()

    await getRecords.execute(getRecords.inputSchema.parse({
      records: sixRecords,
      maxTotalChars: 24000,
    }))
    expect(coreMocks.getChatRecords).toHaveBeenCalledWith(sixRecords, { maxTotalChars: 24000 })
  })

  it('retains flexible detail rounds for explicit write workflows', async () => {
    coreMocks.getChatRecords.mockResolvedValue([])
    const getRecords = toolByName(chatTools(), 'get_records')
    const tenRecords = Array.from({ length: 10 }, (_, index) => ({
      recordType: 'interaction',
      recordId: `record-${index}`,
    }))

    await getRecords.execute(getRecords.inputSchema.parse({
      records: tenRecords,
      maxTotalChars: 32000,
    }))
    await getRecords.execute(getRecords.inputSchema.parse({
      records: [{ recordType: 'project', recordId: 'project-1' }],
    }))

    expect(coreMocks.getChatRecords).toHaveBeenCalledTimes(2)
  })

  it('enforces a lower configured aggregate character budget when input omits it', async () => {
    coreMocks.getChatRecords.mockResolvedValue([])
    const tools = buildChatTools({
      recordDetailBudget: { maxCalls: 1, maxRecords: 3, maxTotalChars: 5000 },
    }) as unknown as Record<string, TestTool>
    const getRecords = toolByName(tools, 'get_records')

    await getRecords.execute(getRecords.inputSchema.parse({
      records: [{ recordType: 'interaction', recordId: 'record-1' }],
    }))

    expect(coreMocks.getChatRecords).toHaveBeenCalledWith(
      [expect.objectContaining({ recordId: 'record-1' })],
      { maxTotalChars: 5000 },
    )
  })

  it('requires a non-blank topic query for search_records', () => {
    const searchRecords = toolByName(chatTools(), 'search_records')

    expect(() => searchRecords.inputSchema.parse({})).toThrow()
    expect(() => searchRecords.inputSchema.parse({ query: '   ' })).toThrow()
    expect(coreMocks.searchRecordCandidates).not.toHaveBeenCalled()
  })

  it('requires approval for every write tool', () => {
    const tools = chatTools()
    for (const name of [
      'create_task',
      'update_task',
      'complete_task',
      'create_person',
      'update_person',
      'create_organization',
      'update_organization',
      'create_project',
      'update_project',
      'log_interaction',
      'remember_fact',
      'update_memory',
      'upsert_person_relationship',
    ]) {
      expect(toolByName(tools, name).needsApproval, name).toBe(true)
    }
  })

  it('saves explicit person relationships through upsertPersonRelationship on approval', async () => {
    coreMocks.upsertPersonRelationship.mockResolvedValue({ id: 'rel-99' })
    const tools = chatTools()
    const upsertTool = toolByName(tools, 'upsert_person_relationship')

    await expect(
      upsertTool.execute(
        upsertTool.inputSchema.parse({
          fromPersonId: 'p-self',
          toPersonId: 'p-maya',
          kind: 'close_friend',
          strength: 5,
          notes: 'College roommates',
        }),
      ),
    ).resolves.toEqual({ kind: 'relationship', action: 'saved', id: 'rel-99' })

    expect(coreMocks.upsertPersonRelationship).toHaveBeenCalledWith({
      fromPersonId: 'p-self',
      toPersonId: 'p-maya',
      kind: 'close_friend',
      strength: 5,
      notes: 'College roommates',
    })
  })

  it('creates, updates, and completes tasks through domain setters', async () => {
    coreMocks.createTask.mockResolvedValue('task-1')
    coreMocks.updateTask.mockResolvedValue(1)
    coreMocks.completeTask.mockResolvedValue(1)
    const tools = chatTools()
    const createTaskTool = toolByName(tools, 'create_task')
    const updateTaskTool = toolByName(tools, 'update_task')
    const completeTaskTool = toolByName(tools, 'complete_task')

    await expect(
      createTaskTool.execute(createTaskTool.inputSchema.parse({ title: 'Send budget' })),
    ).resolves.toEqual({ kind: 'task', action: 'created', id: 'task-1' })
    await expect(
      updateTaskTool.execute(updateTaskTool.inputSchema.parse({ id: 'task-1', status: 'waiting' })),
    ).resolves.toEqual({ kind: 'task', action: 'updated', id: 'task-1', affected: 1 })
    await expect(
      completeTaskTool.execute(completeTaskTool.inputSchema.parse({ id: 'task-1' })),
    ).resolves.toEqual({ kind: 'task', action: 'completed', id: 'task-1', affected: 1 })
    await expect(
      completeTaskTool.execute(completeTaskTool.inputSchema.parse({ id: 'task-2', completedAt: '   ' })),
    ).resolves.toEqual({ kind: 'task', action: 'completed', id: 'task-2', affected: 1 })

    expect(coreMocks.createTask).toHaveBeenCalledWith({ title: 'Send budget' })
    expect(coreMocks.updateTask).toHaveBeenCalledWith('task-1', { status: 'waiting' })
    expect(coreMocks.completeTask).toHaveBeenCalledWith('task-1', undefined)
    expect(coreMocks.completeTask).toHaveBeenCalledWith('task-2', undefined)
  })

  it('executes approved write tools directly from persisted tool input', async () => {
    coreMocks.createTask.mockResolvedValue('task-1')

    await expect(
      executeChatWriteTool('create_task', {
        title: 'Send budget',
        status: 'open',
        priority: 2,
      }),
    ).resolves.toEqual({ kind: 'task', action: 'created', id: 'task-1' })

    expect(coreMocks.createTask).toHaveBeenCalledWith({
      title: 'Send budget',
      status: 'open',
      priority: 2,
    })
  })

  it('throws when an approved update affects no rows', async () => {
    coreMocks.updateTask.mockResolvedValue(0)
    const tools = chatTools()
    const updateTaskTool = toolByName(tools, 'update_task')

    await expect(
      updateTaskTool.execute(updateTaskTool.inputSchema.parse({ id: 'missing-task', status: 'waiting' })),
    ).rejects.toThrow('No task was updated')
  })

  it('logs interactions with participants', async () => {
    coreMocks.createInteraction.mockResolvedValue('interaction-1')
    const tools = chatTools()
    const logInteractionTool = toolByName(tools, 'log_interaction')

    await expect(
      logInteractionTool.execute(
        logInteractionTool.inputSchema.parse({
          kind: 'meeting',
          title: 'Launch sync',
          participants: [{ personId: 'person-1', role: 'attendee' }],
        }),
      ),
    ).resolves.toEqual({ kind: 'interaction', action: 'created', id: 'interaction-1' })

    expect(coreMocks.createInteraction).toHaveBeenCalledWith(
      { kind: 'meeting', title: 'Launch sync' },
      [{ personId: 'person-1', role: 'attendee' }],
    )
  })

  it('stores memories and reports duplicate existing memories', async () => {
    coreMocks.createMemory.mockResolvedValue({ id: 'memory-1', created: false })
    const tools = chatTools()
    const rememberFactTool = toolByName(tools, 'remember_fact')

    await expect(
      rememberFactTool.execute(
        rememberFactTool.inputSchema.parse({
          claim: 'Alex prefers async updates.',
          kind: 'preference',
          subjects: [{ recordType: 'person', recordId: 'person-1', role: 'subject' }],
        }),
      ),
    ).resolves.toEqual({ kind: 'memory', action: 'existing', id: 'memory-1' })

    expect(coreMocks.createMemory).toHaveBeenCalledWith(
      { claim: 'Alex prefers async updates.', kind: 'preference' },
      [{ recordType: 'person', recordId: 'person-1', role: 'subject' }],
    )
  })

  it('finds warm intro paths without approval and returns citable record refs', async () => {
    coreMocks.findIntroPaths.mockResolvedValue({
      selfId: 'self-1',
      target: { kind: 'person', id: 'person-target', name: 'Target Person', found: true },
      paths: [
        {
          hops: [
            {
              fromPersonId: 'self-1',
              toPersonId: 'person-bridge',
              fromName: 'Alex',
              toName: 'Bridge',
              score: 90,
              strength: 5,
              summary: 'Close friend',
              explicitKinds: ['close_friend'],
              sharedInteractionCount: 2,
              smallGroupInteractionCount: 2,
              latestInteractionId: 'int-1',
              latestInteractionTitle: 'Coffee catchup',
              sharedOrganizations: [],
              sharedProjects: [],
            },
            {
              fromPersonId: 'person-bridge',
              toPersonId: 'person-target',
              fromName: 'Bridge',
              toName: 'Target Person',
              score: 72,
              strength: 4,
              summary: 'Friend · Both at Acme',
              explicitKinds: ['friend'],
              sharedInteractionCount: 1,
              smallGroupInteractionCount: 1,
              latestInteractionId: null,
              latestInteractionTitle: null,
              sharedOrganizations: ['Acme'],
              sharedProjects: [],
            },
          ],
          nodeIds: ['self-1', 'person-bridge', 'person-target'],
          connectors: [
            { id: 'person-bridge', name: 'Bridge', headline: 'Partner', relationshipStrength: 5 },
          ],
          targetPerson: {
            id: 'person-target',
            name: 'Target Person',
            headline: 'VP Eng',
            relationshipStrength: null,
          },
          targetAffiliation: null,
          hopCount: 2,
          overallScore: 62,
          strength: 4,
          isDirect: false,
          summary: 'Via Bridge → Target Person',
        },
      ],
    })

    const tools = chatTools()
    const introTool = toolByName(tools, 'find_intro_paths')
    expect(introTool.needsApproval).toBeUndefined()

    const parsed = introTool.inputSchema.parse({
      targetKind: 'person',
      targetId: 'person-target',
      maxHops: 2,
      limit: 5,
    })
    const output = await introTool.execute(parsed)

    expect(coreMocks.findIntroPaths).toHaveBeenCalledWith(
      { kind: 'person', id: 'person-target' },
      { maxHops: 2, limit: 5 },
    )
    expect(output).toMatchObject({
      selfId: 'self-1',
      target: {
        recordType: 'person',
        recordId: 'person-target',
        recordRef: 'person:person-target',
        name: 'Target Person',
        found: true,
      },
      count: 1,
      paths: [
        expect.objectContaining({
          hopCount: 2,
          isDirect: false,
          overallScore: 62,
          connectors: [expect.objectContaining({ recordRef: 'person:person-bridge' })],
          hops: [
            expect.objectContaining({ latestInteractionRef: 'interaction:int-1' }),
            expect.objectContaining({ sharedOrganizations: ['Acme'] }),
          ],
        }),
      ],
    })

    expect(() =>
      introTool.inputSchema.parse({ targetKind: 'person', targetId: '   ' }),
    ).toThrow()
    expect(() =>
      introTool.inputSchema.parse({ targetKind: 'person', targetId: 'p1', maxHops: 4 }),
    ).toThrow()
  })
})
