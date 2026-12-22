import type { QueryClient, QueryKey } from '@tanstack/react-query'
import type {
  BriefReference,
  IntroPathOptions,
  IntroTarget,
  ListInteractionsOptions,
  ListPeopleOptions,
  ListProjectSummariesOptions,
  ListRecentInteractionsOptions,
  ListTasksOptions,
  PersonConnectionsOptions,
  RecordPreviewKind,
} from '@local-brain/core'

/**
 * Centralized TanStack Query key factory for the desktop frontend.
 *
 * Keeps list, detail, neighborhood, and cross-surface invalidations aligned
 * without repeating string literals across hooks and surfaces.
 */
export const queryKeys = {
  setupEnvironment: () => ['setup-environment'] as const,
  importProgress: (root: string, sources: readonly string[], since: string | null, folder: string | null) =>
    ['import-progress', root, sources, since, folder] as const,
  syncReport: (root: string) => ['sync-report', root] as const,
  brains: () => ['brains'] as const,
  activeBrain: () => ['active-brain'] as const,

  self: () => ['self'] as const,

  people: (options?: ListPeopleOptions) =>
    options === undefined ? (['people'] as const) : (['people', options] as const),
  /** Every cached person detail, whatever the id. */
  personDetails: () => ['person'] as const,
  person: (id: string) => ['person', id] as const,
  personEmails: (id: string) => ['person', id, 'emails'] as const,
  personPhones: (id: string) => ['person', id, 'phones'] as const,
  directoryAffiliations: () => ['people', 'directory-affiliations'] as const,
  personAffiliations: (id: string) => ['person', id, 'affiliations'] as const,
  personLinks: (id: string) => ['person', id, 'links'] as const,
  personRelationships: (personId?: string) =>
    personId === undefined
      ? (['person-relationships'] as const)
      : (['person-relationships', personId] as const),
  personConnections: (personId?: string, options?: PersonConnectionsOptions) =>
    personId === undefined
      ? (['person-connections'] as const)
      : options === undefined
        ? (['person-connections', personId] as const)
        : (['person-connections', personId, options] as const),
  introPaths: (target?: IntroTarget | null, options?: IntroPathOptions) =>
    target === undefined
      ? (['intro-paths'] as const)
      : target === null
        ? (['intro-paths', null] as const)
        : options === undefined
          ? (['intro-paths', target.kind, target.id] as const)
          : (['intro-paths', target.kind, target.id, options] as const),

  organizations: () => ['organizations'] as const,
  organization: (id: string) => ['organization', id] as const,
  organizationProfiles: (id: string) => ['organization', id, 'profiles'] as const,
  organizationLinks: (id: string) => ['organization', id, 'links'] as const,

  projects: () => ['projects'] as const,
  projectSummaries: (options?: ListProjectSummariesOptions) =>
    options === undefined
      ? (['project-summaries'] as const)
      : (['project-summaries', options] as const),
  project: (id: string) => ['project', id] as const,
  projectLinks: (id: string) => ['project', id, 'links'] as const,

  taskAssignees: (ids: readonly string[]) => ['people', 'task-assignees', ids] as const,
  activityParticipants: (ids: readonly string[]) => ['people', 'interaction-participants', ids] as const,
  tasks: (options?: ListTasksOptions) =>
    options === undefined ? (['tasks'] as const) : (['tasks', options] as const),
  task: (id: string) => ['task', id] as const,
  taskLinks: (id: string) => ['task', id, 'links'] as const,

  interactions: (options?: ListInteractionsOptions) =>
    options === undefined ? (['interactions'] as const) : (['interactions', options] as const),
  recentInteractions: (options: ListRecentInteractionsOptions) =>
    ['interactions', 'recent', options] as const,
  upcomingEvents: (
    days: number,
    limit: number | null,
    asOf: string | null,
    includeEarlierToday = false,
  ) => ['upcoming-events', days, limit, asOf, includeEarlierToday] as const,
  /** Every cached interaction detail, whatever the id. */
  interactionDetails: () => ['interaction'] as const,
  interaction: (id: string) => ['interaction', id] as const,
  interactionParticipants: (id: string) => ['interaction', id, 'participants'] as const,
  interactionEventDetail: (id: string) => ['interaction', id, 'event-detail'] as const,
  interactionLinks: (id: string) => ['interaction', id, 'links'] as const,

  document: (id: string) => ['document', id] as const,
  documentLinks: (id: string) => ['document', id, 'links'] as const,
  documentEvidence: (id: string) => ['document', id, 'evidence'] as const,

  asset: (id: string) => ['asset', id] as const,

  recordPreview: (kind?: RecordPreviewKind | null, id?: string | null) =>
    kind === undefined && id === undefined
      ? (['record-preview'] as const)
      : (['record-preview', kind ?? null, id ?? null] as const),
  externalIdentities: (recordType: string, recordId: string) =>
    [recordType, recordId, 'external-identities'] as const,
  recordProvenance: (recordType: string, recordId: string) =>
    [recordType, recordId, 'provenance'] as const,

  memories: (recordType?: string, recordId?: string) =>
    recordType === undefined || recordId === undefined
      ? (['memories'] as const)
      : (['memories', recordType, recordId] as const),
  citations: (subjectType?: string, subjectId?: string) =>
    subjectType === undefined || subjectId === undefined
      ? (['citations'] as const)
      : (['citations', subjectType, subjectId] as const),

  suggestions: () => ['suggestions'] as const,
  openSuggestions: () => ['suggestions', 'open'] as const,

  graph: () => ['graph'] as const,
  paletteSearch: (query?: string) =>
    query === undefined ? (['palette-search'] as const) : (['palette-search', query] as const),

  chatConversations: () => ['chat-conversations'] as const,
  chatMessages: (conversationId: string | null) => ['chat-messages', conversationId] as const,

  briefSources: (refs: readonly BriefReference[]) => ['daily-brief-note', 'sources', refs] as const,
  dailyBriefNote: (date?: string) =>
    date === undefined ? (['daily-brief-note'] as const) : (['daily-brief-note', date] as const),
  brainHealth: () => ['brain-health'] as const,
  embeddingsStatus: () => ['embeddings-status'] as const,

  modelStatus: () => ['model-status'] as const,
  modelSettings: () => ['model-settings'] as const,
  chatSettings: () => ['chat-settings'] as const,
  cliAiDetection: () => ['cli-ai-detection'] as const,
  calendarAuthorization: () => ['calendar', 'authorization'] as const,
  calendarSettings: () => ['calendar', 'settings'] as const,
  calendars: () => ['calendar', 'calendars'] as const,
  calendarLiveEvents: (days?: number, calendarIds?: readonly string[]) =>
    days === undefined || calendarIds === undefined
      ? (['calendar', 'live-events'] as const)
      : (['calendar', 'live-events', days, calendarIds] as const),
  appVersion: () => ['app-version'] as const,
  cliStatus: () => ['cli-status'] as const,
  skillStatus: () => ['skill-status'] as const,
  firstRun: () => ['first-run'] as const,
} as const

/** Root query keys scoped to brain records and derived indexes (excludes app/install/picker state). */
const BRAIN_RECORD_ROOT_KEYS: ReadonlyArray<readonly [string]> = [
  ['self'],
  ['people'],
  ['person'],
  ['person-relationships'],
  ['person-connections'],
  ['intro-paths'],
  ['organizations'],
  ['organization'],
  ['projects'],
  ['project-summaries'],
  ['project'],
  ['tasks'],
  ['task'],
  ['interactions'],
  ['interaction'],
  ['upcoming-events'],
  ['document'],
  ['asset'],
  ['record-preview'],
  ['memories'],
  ['citations'],
  ['suggestions'],
  ['palette-search'],
  ['graph'],
  ['daily-brief-note'],
  ['brain-health'],
  ['embeddings-status'],
]

/** Invalidate each key (and its descendants), resolving once all active refetches settle. */
export async function invalidateQueryKeys(
  queryClient: QueryClient,
  keys: readonly QueryKey[],
): Promise<void> {
  await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })))
}

/**
 * Invalidate all record, neighborhood, search, graph, suggestion, and health
 * queries for the active brain without touching app-level settings/CLI/picker queries.
 */
export async function invalidateBrainRecordQueries(queryClient: QueryClient): Promise<void> {
  await invalidateQueryKeys(queryClient, BRAIN_RECORD_ROOT_KEYS)
}
