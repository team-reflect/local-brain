// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setBridge, type Task } from '@local-brain/core'
import { PALETTE_SEARCH_QUERY_KEY } from './search'
import {
  useCreateTask,
  useInteractions,
  usePeople,
  useProjectSummaries,
  useRecordPreview,
  useSetTaskCompleted,
  useTask,
  useTasks,
  useUpcomingEvents,
  useUpsertSelfProfile,
} from './records'

const TASK: Task = {
  id: 'task-1',
  title: 'Send the proposal',
  description: null,
  status: 'open',
  priority: null,
  projectId: 'project-1',
  dueAt: '2026-07-14',
  scheduledFor: null,
  completedAt: null,
  originDocumentId: null,
  originInteractionId: null,
  sourceRecordType: null,
  sourceRecordId: null,
  createdAt: '2026-07-13T08:00:00.000Z',
  updatedAt: '2026-07-13T08:00:00.000Z',
  archivedAt: null,
}

afterEach(() => {
  setBridge(null)
})

describe('useSetTaskCompleted', () => {
  it('optimistically updates task views and restores every snapshot on failure', async () => {
    let rejectWrite: (reason: Error) => void = () => {}
    const write = new Promise<number>((_resolve, reject) => {
      rejectWrite = reject
    })
    setBridge({
      invoke: (command) =>
        command === 'db_execute' ? write : Promise.reject(new Error(`Unexpected command: ${command}`)),
    })

    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
    })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const openTasksKey = ['tasks', { status: 'open' }] as const
    const taskKey = ['task', TASK.id] as const
    const projectLinksKey = ['project', 'project-1', 'links'] as const
    const searchKey = [...PALETTE_SEARCH_QUERY_KEY, 'proposal'] as const
    queryClient.setQueryData(openTasksKey, [TASK])
    queryClient.setQueryData(taskKey, TASK)
    queryClient.setQueryData(projectLinksKey, {
      tasks: [
        {
          kind: 'task',
          id: TASK.id,
          title: TASK.title,
          subtitle: 'open',
          status: 'open',
          dueAt: TASK.dueAt,
          scheduledFor: null,
          priority: null,
        },
      ],
    })
    queryClient.setQueryData(searchKey, [
      { kind: 'task', id: TASK.id, title: TASK.title, subtitle: 'open', snippet: null, score: 1 },
    ])

    function Wrapper({ children }: { children: ReactNode }): ReactNode {
      return createElement(QueryClientProvider, { client: queryClient }, children)
    }

    const { result } = renderHook(() => useSetTaskCompleted(), { wrapper: Wrapper })
    act(() => result.current.mutate({ id: TASK.id, completed: true }))

    await waitFor(() => expect(result.current.isPending).toBe(true))
    expect(queryClient.getQueryData(openTasksKey)).toEqual([])
    expect(queryClient.getQueryData<Task>(taskKey)).toMatchObject({
      status: 'done',
      completedAt: expect.any(String),
    })
    expect(queryClient.getQueryData<{ tasks: Array<{ status: string; subtitle: string }> }>(projectLinksKey))
      .toMatchObject({ tasks: [{ status: 'done', subtitle: 'done' }] })
    expect(queryClient.getQueryData<Array<{ subtitle: string }>>(searchKey))
      .toMatchObject([{ subtitle: 'done' }])

    act(() => rejectWrite(new Error('write failed')))
    await waitFor(() => expect(result.current.isError).toBe(true))

    expect(queryClient.getQueryData(openTasksKey)).toEqual([TASK])
    expect(queryClient.getQueryData(taskKey)).toEqual(TASK)
    expect(queryClient.getQueryData<{ tasks: Array<{ status: string; subtitle: string }> }>(projectLinksKey))
      .toMatchObject({ tasks: [{ status: 'open', subtitle: 'open' }] })
    expect(queryClient.getQueryData<Array<{ subtitle: string }>>(searchKey))
      .toMatchObject([{ subtitle: 'open' }])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['graph'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: PALETTE_SEARCH_QUERY_KEY })
    expect(invalidate.mock.calls.some(([filters]) => typeof filters?.predicate === 'function')).toBe(true)
  })
})

describe('useCreateTask', () => {
  it('refreshes task discovery and the selected project after creation', async () => {
    setBridge({
      invoke: (command) =>
        command === 'db_execute'
          ? Promise.resolve(1)
          : Promise.reject(new Error(`Unexpected command: ${command}`)),
    })
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
    })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    function Wrapper({ children }: { children: ReactNode }): ReactNode {
      return createElement(QueryClientProvider, { client: queryClient }, children)
    }

    const { result } = renderHook(() => useCreateTask(), { wrapper: Wrapper })
    let createdId = ''
    await act(async () => {
      createdId = await result.current.mutateAsync({
        title: 'Prepare launch brief',
        projectId: 'project-1',
      })
    })

    expect(createdId).toHaveLength(26)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['tasks'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['graph'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: PALETTE_SEARCH_QUERY_KEY })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['project', 'project-1', 'links'] })
  })
})

describe('useUpsertSelfProfile', () => {
  it('refreshes the relationship views that are computed from the self record', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    setBridge({
      invoke: (command, args) =>
        Promise.resolve(
          command === 'active_database_identity'
            ? { databasePath: '/brain.sqlite', generation: 1 }
            : command === 'db_query'
              ? []
              : command === 'db_batch'
                ? ((args['statements'] as unknown[]) ?? []).map(() => 1)
                : 1,
        ),
    })
    const { result } = renderHook(() => useUpsertSelfProfile(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    })

    await act(async () => {
      await result.current.mutateAsync({ fullName: 'Ada Lovelace' })
    })

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['intro-paths'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['person-connections'] })
  })
})

describe('useTask database identity', () => {
  function Wrapper({ children }: { children: ReactNode }): ReactNode {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }

  it('rejects a task read if the database switches while it is loading', async () => {
    let generation = 1
    setBridge({
      invoke: async (command) => {
        if (command === 'active_database_identity') {
          return { databasePath: '/brain.sqlite', generation }
        }
        if (command === 'db_query') {
          generation = 2
          return [{ id: TASK.id, title: TASK.title }]
        }
        throw new Error(`Unexpected command: ${command}`)
      },
    })
    const { result } = renderHook(() => useTask(TASK.id), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
    expect(result.current.error).toMatchObject({ kind: 'stale' })
  })

  it('fails closed when the task read cannot capture a database identity', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('Identity unavailable')
    })
    setBridge({ invoke })
    const { result } = renderHook(() => useTask(TASK.id), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
    expect(invoke).toHaveBeenCalledExactlyOnceWith('active_database_identity', {})
  })
})

describe('core data hooks (interactions, upcoming events, project summaries, people, tasks, preview)', () => {
  function Wrapper({ children }: { children: ReactNode }): ReactNode {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }

  it('useInteractions defaults to past timeframe so future events never leak', async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = []
    setBridge({
      invoke: (command, args) => {
        if (command === 'db_query') {
          seen.push({
            sql: String((args as { sql: string }).sql),
            params: (args as { params: unknown[] }).params,
          })
          return Promise.resolve([
            {
              id: 'int-1',
              kind: 'meeting',
              title: 'Yesterday sync',
              body_text: null,
              summary: null,
              occurred_at: '2026-11-29T10:00:00.000Z',
              ended_at: null,
              duration_seconds: null,
              location: null,
              external_id: null,
              original_path: null,
              original_url: null,
              content_hash: null,
              metadata_json: null,
              created_at: '2026-11-29T10:00:00.000Z',
              updated_at: '2026-11-29T10:00:00.000Z',
              archived_at: null,
            },
          ])
        }
        return Promise.reject(new Error(`Unexpected command: ${command}`))
      },
    })

    const { result } = renderHook(() => useInteractions(5), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toHaveLength(1)
    expect(seen[0]?.sql).toContain('"occurred_at" <= ?')
    expect(seen[0]?.sql).toContain('order by "occurred_at" desc')
    expect(seen[0]?.params).toContain(5)
  })

  it('useUpcomingEvents queries upcoming events and meetings ordered ascending within the day window', async () => {
    const sqlSeen: string[] = []
    const upcomingAt = new Date(Date.now() + 2 * 86_400_000).toISOString()
    setBridge({
      invoke: (command, args) => {
        if (command !== 'db_query') return Promise.reject(new Error(`Unexpected command: ${command}`))
        const sql = String((args as { sql: string }).sql)
        sqlSeen.push(sql)
        if (sql.includes('from "interactions"')) {
          return Promise.resolve([
            {
              id: 'ev-1',
              kind: 'meeting',
              title: 'Dentist',
              occurred_at: upcomingAt,
              ended_at: null,
              duration_seconds: null,
              location: 'Austin',
              summary: null,
              metadata_json: null,
              original_url: null,
              updated_at: upcomingAt,
              event_details_id: 'ev-1',
              booking_id: null,
              lodging_stay_id: null,
              provider_name: 'Google Calendar',
              is_all_day: 0,
              subtype: 'appointment',
              venue_name: null,
            },
          ])
        }
        return Promise.resolve([])
      },
    })

    const { result } = renderHook(() => useUpcomingEvents(14), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toMatchObject([
      {
        id: 'ev-1',
        kind: 'meeting',
        title: 'Dentist',
        channel: 'Google Calendar',
        projects: [],
        people: [],
      },
    ])
    expect(sqlSeen[0]).toContain('"interactions"."kind" in (?, ?)')
    expect(sqlSeen[0]).toContain('"interactions"."occurred_at" >= ?')
    expect(sqlSeen[0]).toContain('"interactions"."occurred_at" <= ?')
    expect(sqlSeen[0]).toContain('order by "interactions"."occurred_at" asc')
  })

  it('useProjectSummaries aggregates project task counts and activity', async () => {
    setBridge({
      invoke: (command, args) => {
        if (command !== 'db_query') return Promise.reject(new Error(`Unexpected command: ${command}`))
        const sql = String((args as { sql: string }).sql)
        if (sql.includes('from "projects"')) {
          return Promise.resolve([
            {
              id: 'proj-1',
              name: 'House',
              status: 'active',
              kind: null,
              summary: null,
              notes: null,
              started_on: null,
              target_date: null,
              completed_on: null,
              created_at: '2026-11-01T00:00:00.000Z',
              updated_at: '2026-11-10T00:00:00.000Z',
              archived_at: null,
            },
          ])
        }
        if (sql.includes('from "tasks"')) {
          return Promise.resolve([
            {
              id: 't1',
              project_id: 'proj-1',
              title: 'Pick tile',
              status: 'open',
              due_at: '2026-12-04',
              created_at: '2026-11-20T00:00:00.000Z',
              updated_at: '2026-11-20T00:00:00.000Z',
            },
          ])
        }
        return Promise.resolve([])
      },
    })

    const { result } = renderHook(() => useProjectSummaries(), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.[0]).toMatchObject({
      id: 'proj-1',
      name: 'House',
      openTaskCount: 1,
      waitingTaskCount: 0,
      doneTaskCount: 0,
      nextDueTask: { id: 't1', title: 'Pick tile', dueAt: '2026-12-04', status: 'open' },
    })
  })

  it('usePeople forwards sort options and useTasks exposes projectName', async () => {
    const sqlSeen: string[] = []
    setBridge({
      invoke: (command, args) => {
        if (command !== 'db_query') return Promise.reject(new Error(`Unexpected command: ${command}`))
        const sql = String((args as { sql: string }).sql)
        sqlSeen.push(sql)
        if (sql.includes('from "people"')) {
          return Promise.resolve([
            {
              id: 'p1',
              full_name: 'Ada Lovelace',
              is_self: 0,
              relationship_strength: 5,
              last_interaction_at: '2026-11-20T00:00:00.000Z',
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-11-20T00:00:00.000Z',
              archived_at: null,
            },
          ])
        }
        if (sql.includes('from "tasks"')) {
          return Promise.resolve([{ ...TASK, project_id: 'proj-1', project_name: 'Finance' }])
        }
        return Promise.resolve([])
      },
    })

    const peopleHook = renderHook(() => usePeople({ sort: 'strength' }), { wrapper: Wrapper })
    await waitFor(() => expect(peopleHook.result.current.isSuccess).toBe(true))
    expect(peopleHook.result.current.data?.[0]?.lastSeenAt).toBe('2026-11-20T00:00:00.000Z')
    expect(sqlSeen.some((s) => s.includes('relationship_strength') && s.includes('desc'))).toBe(true)

    const tasksHook = renderHook(() => useTasks(), { wrapper: Wrapper })
    await waitFor(() => expect(tasksHook.result.current.isSuccess).toBe(true))
    expect(tasksHook.result.current.data?.[0]?.projectName).toBe('Finance')
  })

  it('useRecordPreview stays idle until kind and id are provided, then loads preview', async () => {
    const invoke = vi.fn((command: string, args: Record<string, unknown>) => {
      if (command !== 'db_query') return Promise.reject(new Error(`Unexpected command: ${command}`))
      const sql = String(args['sql'])
      if (sql.includes('from "projects"') && sql.includes('where "id" = ?')) {
        return Promise.resolve([
          {
            id: 'proj-1',
            name: 'Travel',
            status: 'active',
            kind: null,
            summary: '### Plan\nBook flights.',
            notes: null,
            started_on: null,
            target_date: null,
            completed_on: null,
            created_at: '2026-11-01T00:00:00.000Z',
            updated_at: '2026-11-15T00:00:00.000Z',
            archived_at: null,
          },
        ])
      }
      return Promise.resolve([])
    })
    setBridge({ invoke })

    const idleHook = renderHook(() => useRecordPreview(null, null), { wrapper: Wrapper })
    expect(idleHook.result.current.fetchStatus).toBe('idle')
    expect(invoke).not.toHaveBeenCalled()

    const activeHook = renderHook(() => useRecordPreview('project', 'proj-1'), { wrapper: Wrapper })
    await waitFor(() => expect(activeHook.result.current.isSuccess).toBe(true))
    expect(activeHook.result.current.data).toMatchObject({
      kind: 'project',
      id: 'proj-1',
      title: 'Travel',
      summary: 'Plan Book flights.',
    })
  })
})
