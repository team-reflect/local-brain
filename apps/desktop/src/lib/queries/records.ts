import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  activeDatabaseIdentity,
  archiveTask,
  assertActiveDatabaseIdentity,
  completeTask,
  createProject,
  createTask,
  getAssetDetail,
  getDocument,
  getDocumentLinks,
  getGraph,
  getInteraction,
  getInteractionEventDetail,
  getInteractionLinks,
  getOrganization,
  getOrganizationLinks,
  getPerson,
  getPersonLinks,
  getProject,
  getProjectLinks,
  getRecordPreview,
  getSelf,
  getTask,
  getTaskLinks,
  listExternalIdentitySummariesForRecord,
  listAllTaskAssignees,
  listInteractionParticipants,
  listInteractions,
  listOrganizationProfiles,
  listOrganizations,
  listPeople,
  listPersonAffiliations,
  listPersonEmails,
  listPersonPhones,
  listProjectSummaries,
  listRecentInteractions,
  listRecordProvenanceForRecord,
  listProjects,
  listTasks,
  listUpcomingEvents,
  setTaskCompleted,
  updateTask,
  type DatabaseIdentity,
  type ListInteractionsOptions,
  type ListPeopleOptions,
  type ListProjectSummariesOptions,
  type ListRecentInteractionsOptions,
  type ListTasksOptions,
  type ListUpcomingEventsOptions,
  type NewProject,
  type NewTask,
  type RecordPreviewKind,
  type Task,
  type TaskPatch,
} from '@local-brain/core'
import {
  applyOptimisticCompletion,
  cancelTaskViews,
  completionSnapshots,
  invalidateTaskViews,
  type SetTaskCompletedInput,
} from './optimistic-tasks'

export { invalidateTaskViews, type SetTaskCompletedInput } from './optimistic-tasks'

/**
 * Read hooks for the typed records and their linked-record neighborhoods, plus
 * the two task mutations. Components read data through these, never the bridge or
 * SQL directly.
 */

interface SetTaskCompletedCallbacks {
  onError?: (error: Error, input: SetTaskCompletedInput) => void
}

export function useSelf() {
  return useQuery({ queryKey: ['self'], queryFn: () => getSelf().then((p) => p ?? null) })
}

export function usePeople(options: ListPeopleOptions = {}) {
  return useQuery({ queryKey: ['people', options], queryFn: () => listPeople(options) })
}

export function usePerson(id: string) {
  return useQuery({ queryKey: ['person', id], queryFn: () => getPerson(id).then((p) => p ?? null) })
}

export function usePersonEmails(id: string) {
  return useQuery({ queryKey: ['person', id, 'emails'], queryFn: () => listPersonEmails(id) })
}

export function usePersonPhones(id: string) {
  return useQuery({ queryKey: ['person', id, 'phones'], queryFn: () => listPersonPhones(id) })
}

export function usePersonAffiliations(id: string) {
  return useQuery({
    queryKey: ['person', id, 'affiliations'],
    queryFn: () => listPersonAffiliations(id),
  })
}

export function useProjects() {
  return useQuery({ queryKey: ['projects'], queryFn: () => listProjects() })
}

export function useProjectSummaries(options: ListProjectSummariesOptions = {}) {
  return useQuery({
    queryKey: ['project-summaries', options],
    queryFn: () => listProjectSummaries(options),
  })
}

export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: NewProject) => createProject(input),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['projects'] }),
        queryClient.invalidateQueries({ queryKey: ['project-summaries'] }),
        queryClient.invalidateQueries({ queryKey: ['graph'] }),
      ])
    },
  })
}

/** Create a task and refresh every task-discovery surface after it commits. */
export function useCreateTask() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: NewTask) => createTask(input),
    onSuccess: async (_id, input) => {
      await Promise.all([
        invalidateTaskViews(queryClient),
        ...(input.projectId
          ? [queryClient.invalidateQueries({ queryKey: ['project', input.projectId, 'links'] })]
          : []),
      ])
    },
  })
}

export function useProject(id: string) {
  return useQuery({ queryKey: ['project', id], queryFn: () => getProject(id).then((p) => p ?? null) })
}

export function useTasks(options: ListTasksOptions = {}) {
  return useQuery({ queryKey: ['tasks', options], queryFn: () => listTasks(options) })
}

/** A task and the exact database connection that supplied its editable fields. */
export interface TaskWithIdentity extends Task {
  databaseIdentity: DatabaseIdentity
}

export function useTask(id: string) {
  return useQuery({
    queryKey: ['task', id],
    queryFn: async (): Promise<TaskWithIdentity | null> => {
      const databaseIdentity = await activeDatabaseIdentity()
      const task = await getTask(id)
      await assertActiveDatabaseIdentity(databaseIdentity)
      return task ? { ...task, databaseIdentity } : null
    },
  })
}

/** Update only the brain that supplied the editor's task. */
export function useUpdateTask(id: string, databaseIdentity: DatabaseIdentity) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (patch: TaskPatch) => updateTask(id, patch, databaseIdentity),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
        queryClient.invalidateQueries({ queryKey: ['task', id] }),
        queryClient.invalidateQueries({ queryKey: ['task', id, 'links'] }),
        queryClient.invalidateQueries({ queryKey: ['task-assignees'] }),
        queryClient.invalidateQueries({ queryKey: ['projects'] }),
        queryClient.invalidateQueries({ queryKey: ['project-summaries'] }),
        queryClient.invalidateQueries({ queryKey: ['project'] }),
        queryClient.invalidateQueries({ queryKey: ['record-preview'] }),
        queryClient.invalidateQueries({ queryKey: ['graph'] }),
      ])
    },
  })
}

/**
 * Interactions list. Defaults to `timeframe: 'past'` (`occurred_at <= now`) so
 * future calendar events never leak into "Recent interactions". Pass
 * `{ timeframe: 'all' }` or `{ timeframe: 'upcoming' }` to override.
 */
export function useInteractions(limitOrOptions?: number | ListInteractionsOptions) {
  const options: ListInteractionsOptions =
    typeof limitOrOptions === 'number'
      ? { limit: limitOrOptions, timeframe: 'past' }
      : { timeframe: 'past', ...limitOrOptions }
  return useQuery({
    queryKey: ['interactions', options],
    queryFn: () => listInteractions(options),
  })
}

/** Past interactions (`occurred_at <= now`), most recent first. */
export function useRecentInteractions(
  limit?: number,
  options: Omit<ListRecentInteractionsOptions, 'limit'> = {},
) {
  const queryOptions: ListRecentInteractionsOptions =
    limit !== undefined ? { ...options, limit } : { ...options }
  return useQuery({
    queryKey: ['interactions', 'recent', queryOptions],
    queryFn: () => listRecentInteractions(queryOptions),
  })
}

/** Upcoming calendar/event interactions in the next `days` days (default 7), soonest first. */
export function useUpcomingEvents(
  days = 7,
  options: Omit<ListUpcomingEventsOptions, 'days'> = {},
) {
  const queryOptions: ListUpcomingEventsOptions = { ...options, days }
  return useQuery({
    queryKey: [
      'upcoming-events',
      days,
      options.limit ?? null,
      options.asOf ?? null,
      options.includeEarlierToday ?? false,
    ],
    queryFn: () => listUpcomingEvents(queryOptions),
  })
}

/**
 * Unified record + neighborhood preview hook for Spotlight 2.0 and Inspector Sheets.
 * Idle until both `kind` and `id` are provided.
 */
export function useRecordPreview(
  kind: RecordPreviewKind | null | undefined,
  id: string | null | undefined,
) {
  return useQuery({
    queryKey: ['record-preview', kind ?? null, id ?? null],
    queryFn: () => (kind && id ? getRecordPreview(kind, id) : Promise.resolve(null)),
    enabled: Boolean(kind && id),
  })
}

export function useInteraction(id: string) {
  return useQuery({
    queryKey: ['interaction', id],
    queryFn: () => getInteraction(id).then((i) => i ?? null),
  })
}

export function useInteractionParticipants(id: string) {
  return useQuery({
    queryKey: ['interaction', id, 'participants'],
    queryFn: () => listInteractionParticipants(id),
  })
}

export function useInteractionEventDetail(id: string) {
  return useQuery({
    queryKey: ['interaction', id, 'event-detail'],
    queryFn: () => getInteractionEventDetail(id).then((eventDetail) => eventDetail ?? null),
  })
}

export function useDocument(id: string) {
  return useQuery({
    queryKey: ['document', id],
    queryFn: () => getDocument(id).then((d) => d ?? null),
  })
}

export function useAssetDetail(id: string) {
  return useQuery({
    queryKey: ['asset', id],
    queryFn: () => getAssetDetail(id).then((asset) => asset ?? null),
  })
}

export function useCompleteTask() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => completeTask(id),
    onSuccess: (_count, id) => invalidateTaskViews(queryClient, id),
  })
}

/**
 * Reversibly complete or reopen a task with immediate cache feedback.
 * Failed writes restore every optimistically changed cache before refetching.
 */
export function useSetTaskCompleted(callbacks: SetTaskCompletedCallbacks = {}) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, completed }: SetTaskCompletedInput) => setTaskCompleted(id, completed),
    onMutate: async (input) => {
      await cancelTaskViews(queryClient, input.id)
      const snapshots = completionSnapshots(queryClient, input.id)
      applyOptimisticCompletion(queryClient, snapshots, input)
      return { snapshots }
    },
    onError: (error, input, context) => {
      for (const snapshot of context?.snapshots ?? []) {
        queryClient.setQueryData(snapshot.queryKey, snapshot.data)
      }
      callbacks.onError?.(error, input)
    },
    onSettled: async (_data, _error, input) => {
      await invalidateTaskViews(queryClient, input.id)
    },
  })
}

export function useArchiveTask() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => archiveTask(id),
    onSuccess: (_count, id) => invalidateTaskViews(queryClient, id),
  })
}

/** All task assignees across all tasks. Returns a Map<taskId, {id, name}[]> when loaded. */
export function useAllTaskAssignees() {
  return useQuery({
    queryKey: ['task-assignees'],
    queryFn: () => listAllTaskAssignees(),
    select: (rows) => {
      const map = new Map<string, { taskId: string; personId: string; personName: string }[]>()
      for (const row of rows) {
        const list = map.get(row.taskId) ?? []
        list.push(row)
        map.set(row.taskId, list)
      }
      return map
    },
  })
}

export function useOrganizations() {
  return useQuery({ queryKey: ['organizations'], queryFn: () => listOrganizations() })
}

export function useOrganization(id: string) {
  return useQuery({
    queryKey: ['organization', id],
    queryFn: () => getOrganization(id).then((o) => o ?? null),
  })
}

export function useOrganizationProfiles(id: string) {
  return useQuery({
    queryKey: ['organization', id, 'profiles'],
    queryFn: () => listOrganizationProfiles(id),
  })
}

export function useExternalIdentities(recordType: string, recordId: string) {
  return useQuery({
    queryKey: [recordType, recordId, 'external-identities'],
    queryFn: () => listExternalIdentitySummariesForRecord(recordType, recordId),
  })
}

export function useRecordProvenance(recordType: string, recordId: string) {
  return useQuery({
    queryKey: [recordType, recordId, 'provenance'],
    queryFn: () => listRecordProvenanceForRecord(recordType, recordId),
  })
}

// Linked-record neighborhoods
export function usePersonLinks(id: string) {
  return useQuery({ queryKey: ['person', id, 'links'], queryFn: () => getPersonLinks(id) })
}

export function useOrganizationLinks(id: string) {
  return useQuery({ queryKey: ['organization', id, 'links'], queryFn: () => getOrganizationLinks(id) })
}

export function useProjectLinks(id: string) {
  return useQuery({ queryKey: ['project', id, 'links'], queryFn: () => getProjectLinks(id) })
}

export function useTaskLinks(id: string) {
  return useQuery({ queryKey: ['task', id, 'links'], queryFn: () => getTaskLinks(id) })
}

export function useDocumentLinks(id: string) {
  return useQuery({ queryKey: ['document', id, 'links'], queryFn: () => getDocumentLinks(id) })
}

export function useInteractionLinks(id: string) {
  return useQuery({ queryKey: ['interaction', id, 'links'], queryFn: () => getInteractionLinks(id) })
}

// Graph
export function useGraph() {
  return useQuery({ queryKey: ['graph'], queryFn: getGraph })
}
