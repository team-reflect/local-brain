import type { QueryClient, QueryKey } from '@tanstack/react-query'
import type { LinkedTask, ListTasksOptions, SearchHit, Task } from '@local-brain/core'
import { queryKeys } from './keys'

/** Input accepted by the reversible task-completion mutation. */
export interface SetTaskCompletedInput {
  id: string
  completed: boolean
}

export interface QuerySnapshot {
  queryKey: QueryKey
  data: unknown
}

interface TaskLinkedNeighborhood {
  tasks: LinkedTask[]
}

const TASK_LINK_OWNER_KEYS = new Set(['person', 'organization', 'project', 'document', 'interaction'])

function isTaskLinkedNeighborhoodKey(queryKey: QueryKey): boolean {
  return queryKey.length === 3 && queryKey[2] === 'links' && TASK_LINK_OWNER_KEYS.has(String(queryKey[0]))
}

function completionStatus(completed: boolean): 'done' | 'open' {
  return completed ? 'done' : 'open'
}

function optimisticTask(task: Task, input: SetTaskCompletedInput, changedAt: string): Task {
  return {
    ...task,
    status: completionStatus(input.completed),
    completedAt: input.completed ? changedAt : null,
    updatedAt: changedAt,
  }
}

function optimisticTaskList(
  tasks: Task[],
  queryKey: QueryKey,
  input: SetTaskCompletedInput,
  changedAt: string,
): Task[] {
  const options = queryKey[1]
  const filteredStatus =
    typeof options === 'object' && options !== null && 'status' in options
      ? (options as ListTasksOptions).status
      : undefined
  const nextStatus = completionStatus(input.completed)

  return tasks.flatMap((task) => {
    if (task.id !== input.id) return [task]
    if (filteredStatus !== undefined && filteredStatus !== nextStatus) return []
    return [optimisticTask(task, input, changedAt)]
  })
}

function optimisticLinkedNeighborhood(
  value: TaskLinkedNeighborhood,
  input: SetTaskCompletedInput,
): TaskLinkedNeighborhood {
  const status = completionStatus(input.completed)
  return {
    ...value,
    tasks: value.tasks.map((task) =>
      task.id === input.id ? { ...task, status, subtitle: status } : task,
    ),
  }
}

function optimisticSearchResults(results: SearchHit[], input: SetTaskCompletedInput): SearchHit[] {
  const status = completionStatus(input.completed)
  return results.map((hit) =>
    hit.kind === 'task' && hit.id === input.id ? { ...hit, subtitle: status } : hit,
  )
}

export function completionSnapshots(queryClient: QueryClient, id: string): QuerySnapshot[] {
  const entries = [
    ...queryClient.getQueriesData({ queryKey: queryKeys.tasks() }),
    ...queryClient.getQueriesData({ queryKey: queryKeys.task(id), exact: true }),
    ...queryClient.getQueriesData({
      predicate: (query) => isTaskLinkedNeighborhoodKey(query.queryKey),
    }),
    ...queryClient.getQueriesData({ queryKey: queryKeys.paletteSearch() }),
  ]
  return entries.map(([queryKey, data]) => ({ queryKey, data }))
}

export async function cancelTaskViews(queryClient: QueryClient, id: string): Promise<void> {
  await Promise.all([
    queryClient.cancelQueries({ queryKey: queryKeys.tasks() }),
    queryClient.cancelQueries({ queryKey: queryKeys.task(id), exact: true }),
    queryClient.cancelQueries({
      predicate: (query) => isTaskLinkedNeighborhoodKey(query.queryKey),
    }),
    queryClient.cancelQueries({ queryKey: queryKeys.paletteSearch() }),
  ])
}

export async function invalidateTaskViews(queryClient: QueryClient, id?: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.tasks() }),
    ...(id ? [queryClient.invalidateQueries({ queryKey: queryKeys.task(id) })] : []),
    queryClient.invalidateQueries({
      predicate: (query) => isTaskLinkedNeighborhoodKey(query.queryKey),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.projects() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.projectSummaries() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.recordPreview() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.graph() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.brainHealth() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.paletteSearch() }),
  ])
}

export function applyOptimisticCompletion(
  queryClient: QueryClient,
  snapshots: QuerySnapshot[],
  input: SetTaskCompletedInput,
): void {
  const changedAt = new Date().toISOString()
  for (const snapshot of snapshots) {
    const [scope, keyId] = snapshot.queryKey
    if (scope === 'tasks' && Array.isArray(snapshot.data)) {
      queryClient.setQueryData(
        snapshot.queryKey,
        optimisticTaskList(snapshot.data as Task[], snapshot.queryKey, input, changedAt),
      )
    } else if (scope === 'task' && keyId === input.id && snapshot.data) {
      queryClient.setQueryData(
        snapshot.queryKey,
        optimisticTask(snapshot.data as Task, input, changedAt),
      )
    } else if (isTaskLinkedNeighborhoodKey(snapshot.queryKey) && snapshot.data) {
      queryClient.setQueryData(
        snapshot.queryKey,
        optimisticLinkedNeighborhood(snapshot.data as TaskLinkedNeighborhood, input),
      )
    } else if (scope === queryKeys.paletteSearch()[0] && Array.isArray(snapshot.data)) {
      queryClient.setQueryData(
        snapshot.queryKey,
        optimisticSearchResults(snapshot.data as SearchHit[], input),
      )
    }
  }
}
