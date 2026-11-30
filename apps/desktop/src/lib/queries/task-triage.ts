import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import { bulkArchiveStaleTasks, setTaskStatus, type TaskStatus } from '@local-brain/core'
import { invalidateTaskViews } from './records'

/** Input accepted by inline task status triage. */
export interface SetTaskStatusInput {
  id: string
  status: TaskStatus
}

/** Update a single task's lifecycle status inline and refresh affected views. */
export function useSetTaskStatus(): UseMutationResult<number, Error, SetTaskStatusInput> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, status }: SetTaskStatusInput) => setTaskStatus(id, status),
    onSuccess: (_count, input) => invalidateTaskViews(queryClient, input.id),
  })
}

/** Input accepted by bulk stale-task cancellation. */
export interface BulkArchiveStaleTasksInput {
  taskIds: readonly string[]
  reason?: string
}

/** Cancel a batch of stale undated tasks and refresh task + brain health views. */
export function useBulkArchiveStaleTasks(): UseMutationResult<
  number,
  Error,
  BulkArchiveStaleTasksInput
> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ taskIds, reason }: BulkArchiveStaleTasksInput) =>
      bulkArchiveStaleTasks(taskIds, reason),
    onSuccess: () => invalidateTaskViews(queryClient),
  })
}
