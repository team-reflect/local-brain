import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  activeDatabaseIdentity,
  archiveTask,
  assertActiveDatabaseIdentity,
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
  listInteractionParticipants,
  listInteractionParticipantNames,
  listTaskAssignees,
  listInteractions,
  listOrganizationProfiles,
  listOrganizations,
  listPeople,
  listPersonAffiliations,
  listDirectoryAffiliations,
  listPersonEmails,
  listPersonPhones,
  listProjectSummaries,
  listProjects,
  listRecentInteractions,
  listRecordProvenanceForRecord,
  listTasks,
  listUpcomingEvents,
  setTaskCompleted,
  updateTask,
  upsertSelfProfile,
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
  type TaskAssignee,
  type TaskPatch,
  type UpsertSelfProfileInput,
} from '@local-brain/core'
import { queryKeys } from './keys'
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
 * record mutations. Components read data through these, never the bridge or SQL directly.
 */

interface SetTaskCompletedCallbacks {
  onError?: (error: Error, input: SetTaskCompletedInput) => void
}

export function useSelf() {
  return useQuery({
    queryKey: queryKeys.self(),
    queryFn: () => getSelf().then((p) => p ?? null),
  })
}

/** Create or update the brain's self profile (`is_self = 1`) and email handles. */
export function useUpsertSelfProfile() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: UpsertSelfProfileInput) => upsertSelfProfile(input),
    onSuccess: async (personId) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.self() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.people() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.person(personId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.personEmails(personId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.personConnections() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.introPaths() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.graph() }),
      ])
    },
  })
}

export function usePeople(options: ListPeopleOptions = {}, enabled = true) {
  return useQuery({
    queryKey: queryKeys.people(options),
    queryFn: () => listPeople(options),
    enabled,
  })
}

export function usePerson(id: string) {
  return useQuery({
    queryKey: queryKeys.person(id),
    queryFn: () => getPerson(id).then((p) => p ?? null),
  })
}

export function usePersonEmails(id: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.personEmails(id),
    queryFn: () => listPersonEmails(id),
    enabled,
  })
}

export function usePersonPhones(id: string) {
  return useQuery({
    queryKey: queryKeys.personPhones(id),
    queryFn: () => listPersonPhones(id),
  })
}

export function usePersonAffiliations(id: string) {
  return useQuery({
    queryKey: queryKeys.personAffiliations(id),
    queryFn: () => listPersonAffiliations(id),
  })
}

export function useProjects() {
  return useQuery({
    queryKey: queryKeys.projects(),
    queryFn: () => listProjects(),
  })
}

export function useProjectSummaries(options: ListProjectSummariesOptions = {}) {
  return useQuery({
    queryKey: queryKeys.projectSummaries(options),
    queryFn: () => listProjectSummaries(options),
  })
}

export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: NewProject) => createProject(input),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.projects() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.projectSummaries() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.graph() }),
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
          ? [queryClient.invalidateQueries({ queryKey: queryKeys.projectLinks(input.projectId) })]
          : []),
      ])
    },
  })
}

export function useProject(id: string) {
  return useQuery({
    queryKey: queryKeys.project(id),
    queryFn: () => getProject(id).then((p) => p ?? null),
  })
}

export function useTasks(options: ListTasksOptions = {}) {
  return useQuery({
    queryKey: queryKeys.tasks(options),
    queryFn: () => listTasks(options),
  })
}

/** A task and the exact database connection that supplied its editable fields. */
export interface TaskWithIdentity extends Task {
  databaseIdentity: DatabaseIdentity
}

export function useTask(id: string) {
  return useQuery({
    queryKey: queryKeys.task(id),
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
        invalidateTaskViews(queryClient, id),
        queryClient.invalidateQueries({ queryKey: queryKeys.taskLinks(id) }),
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
    queryKey: queryKeys.interactions(options),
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
    queryKey: queryKeys.recentInteractions(queryOptions),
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
    queryKey: queryKeys.upcomingEvents(
      days,
      options.limit ?? null,
      options.asOf ?? null,
      options.includeEarlierToday ?? false,
    ),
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
    queryKey: queryKeys.recordPreview(kind ?? null, id ?? null),
    queryFn: () => (kind && id ? getRecordPreview(kind, id) : Promise.resolve(null)),
    enabled: Boolean(kind && id),
  })
}

export function useInteraction(id: string) {
  return useQuery({
    queryKey: queryKeys.interaction(id),
    queryFn: () => getInteraction(id).then((i) => i ?? null),
  })
}

/** Fetch only the assignees for the visible tasks, in one query. */
export function useTaskAssignees(ids: readonly string[]) {
  return useQuery({
    queryKey: queryKeys.taskAssignees(ids),
    queryFn: () => listTaskAssignees(ids),
    enabled: ids.length > 0,
  })
}

/** Index assignees in one pass for both Tasks and project details. */
export function useAssigneesByTask(ids: readonly string[]): ReadonlyMap<string, readonly TaskAssignee[]> {
  const { data } = useTaskAssignees(ids)
  return useMemo(() => {
    const byTask = new Map<string, TaskAssignee[]>()
    for (const person of data ?? []) {
      const people = byTask.get(person.taskId)
      if (people) people.push(person)
      else byTask.set(person.taskId, [person])
    }
    return byTask
  }, [data])
}

/** Fetch contact names for a batch of recent activity rows. */
export function useActivityParticipants(ids: readonly string[]) {
  return useQuery({
    queryKey: queryKeys.activityParticipants(ids),
    queryFn: () => listInteractionParticipantNames(ids),
    enabled: ids.length > 0,
  })
}

export function useInteractionParticipants(id: string) {
  return useQuery({
    queryKey: queryKeys.interactionParticipants(id),
    queryFn: () => listInteractionParticipants(id),
  })
}

export function useInteractionEventDetail(id: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.interactionEventDetail(id),
    queryFn: () => getInteractionEventDetail(id).then((eventDetail) => eventDetail ?? null),
    enabled,
  })
}

export function useDocument(id: string) {
  return useQuery({
    queryKey: queryKeys.document(id),
    queryFn: () => getDocument(id).then((d) => d ?? null),
  })
}

export function useAssetDetail(id: string) {
  return useQuery({
    queryKey: queryKeys.asset(id),
    queryFn: () => getAssetDetail(id).then((asset) => asset ?? null),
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

/** One read for directory subtitles, headcounts and current colleagues. */
export function useDirectoryAffiliations() {
  return useQuery({
    queryKey: queryKeys.directoryAffiliations(),
    queryFn: listDirectoryAffiliations,
  })
}

export function useOrganizations(enabled = true) {
  return useQuery({
    queryKey: queryKeys.organizations(),
    queryFn: () => listOrganizations(),
    enabled,
  })
}

export function useOrganization(id: string) {
  return useQuery({
    queryKey: queryKeys.organization(id),
    queryFn: () => getOrganization(id).then((o) => o ?? null),
  })
}

export function useOrganizationProfiles(id: string) {
  return useQuery({
    queryKey: queryKeys.organizationProfiles(id),
    queryFn: () => listOrganizationProfiles(id),
  })
}

export function useExternalIdentities(recordType: string, recordId: string) {
  return useQuery({
    queryKey: queryKeys.externalIdentities(recordType, recordId),
    queryFn: () => listExternalIdentitySummariesForRecord(recordType, recordId),
  })
}

export function useRecordProvenance(recordType: string, recordId: string) {
  return useQuery({
    queryKey: queryKeys.recordProvenance(recordType, recordId),
    queryFn: () => listRecordProvenanceForRecord(recordType, recordId),
  })
}

// Linked-record neighborhoods
export function usePersonLinks(id: string) {
  return useQuery({
    queryKey: queryKeys.personLinks(id),
    queryFn: () => getPersonLinks(id),
  })
}

export function useOrganizationLinks(id: string) {
  return useQuery({
    queryKey: queryKeys.organizationLinks(id),
    queryFn: () => getOrganizationLinks(id),
  })
}

export function useProjectLinks(id: string) {
  return useQuery({
    queryKey: queryKeys.projectLinks(id),
    queryFn: () => getProjectLinks(id),
  })
}

export function useTaskLinks(id: string) {
  return useQuery({
    queryKey: queryKeys.taskLinks(id),
    queryFn: () => getTaskLinks(id),
  })
}

export function useDocumentLinks(id: string) {
  return useQuery({
    queryKey: queryKeys.documentLinks(id),
    queryFn: () => getDocumentLinks(id),
  })
}

export function useInteractionLinks(id: string) {
  return useQuery({
    queryKey: queryKeys.interactionLinks(id),
    queryFn: () => getInteractionLinks(id),
  })
}

// Graph
export function useGraph() {
  return useQuery({ queryKey: queryKeys.graph(), queryFn: getGraph })
}
