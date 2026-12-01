/* eslint-disable max-lines -- the public API barrel; grows one block per domain */
export { type AppError, type AppErrorKind, isAppError, toAppError } from './errors'
export {
  activeDatabaseIdentity,
  assertActiveDatabaseIdentity,
  databaseIdentitiesEqual,
  type DatabaseIdentity,
} from './db/identity'
export { ValidationError, requireText } from './validation'
// Field normalization shared by the write boundary, extraction matching, and the
// CLI's Rust twin.
export {
  normalizeName,
  normalizeEmail,
  normalizeDomain,
  squish,
  trimToNull,
} from './text/normalize'
export { sanitizeSnippet, type SanitizeSnippetOptions } from './text/sanitize-snippet'
export { formatInteractionNotes } from './text/format-interaction-notes'
export { type IpcBridge, setBridge, getBridge, hasBridge } from './ipc/bridge'
export { call } from './ipc/invoke'
export { appVersion, type AppInfo } from './ipc/commands'
export { toggleDevtools } from './ipc/devtools'
export {
  setWindowAppearance,
  type WindowAppearanceInput,
  type WindowThemePreference,
} from './ipc/window'
export {
  cliInstall,
  cliStatus,
  cliUninstall,
  type CliInstallState,
  type CliStatus,
} from './ipc/cli'
export {
  cliAiProviderIdSchema,
  cliAgentStatusSchema,
  cliAiDetectionSchema,
  cliAiEventSchema,
  cliAiDetect,
  cliAiStart,
  cliAiCancel,
  onCliAiEvent,
  type CliAgentStatus,
  type CliAiDetection,
  type CliAiEvent,
  type CliAiDetectOptions,
  type CliAiStartRequest,
} from './ipc/cli-ai'
export {
  skillInstall,
  skillStatus,
  skillUninstall,
  type SkillInstallState,
  type SkillStatus,
} from './ipc/skill'
export {
  readTextFile,
  readTextFolder,
  type FileImport,
  type FolderScan,
  type SkippedFile,
} from './ipc/fs'
export {
  CALENDAR_CHANGED_EVENT,
  calendarAuthorizationStatusSchema,
  calendarTypeSchema,
  calendarInfoSchema,
  calendarAttendeeStatusSchema,
  calendarAttendeeSchema,
  calendarAvailabilitySchema,
  calendarEventSchema,
  getCalendarAuthorizationStatus,
  requestCalendarAccess,
  listNativeCalendars,
  listNativeCalendarEvents,
  openCalendarSystemSettings,
  subscribeCalendarChanged,
  type CalendarAuthorizationStatus,
  type CalendarType,
  type CalendarInfo,
  type CalendarAttendeeStatus,
  type CalendarAttendee,
  type CalendarAvailability,
  type CalendarEvent,
  type CalendarRange,
} from './ipc/calendar'

// Database access layer
export { db } from './db/client'
export { execute, executeRaw, batch, type DbStatement } from './db/commands'
export { newId } from './db/id'
export { nowIso, localDateString } from './db/time'

// People
export {
  listPeople,
  getPerson,
  getSelf,
  listPersonAffiliations,
  listPersonEmails,
  listPersonPhones,
  type Person,
  type PersonAffiliation,
  type PersonEmail,
  type PersonPhone,
  type PeopleSort,
  type ListPeopleOptions,
  type GetPersonOptions,
} from './domains/people/getters'
export {
  createPerson,
  updatePerson,
  archivePerson,
  type NewPerson,
  type PersonPatch,
} from './domains/people/setters'

// Projects
export {
  listProjects,
  listProjectSummaries,
  getProject,
  type Project,
  type ProjectSummary,
  type ProjectSummaryNextTask,
  type ProjectSummaryPerson,
  type ListProjectsOptions,
  type ListProjectSummariesOptions,
} from './domains/projects/getters'
export {
  getProjectIntelligence,
  type ProjectAiNote,
  type ProjectExtractedFact,
  type ProjectIntelligence,
  type ProjectMemory,
  type ProjectTag,
} from './domains/projects/intelligence'
export {
  createProject,
  updateProject,
  completeProject,
  archiveProject,
  type NewProject,
  type ProjectPatch,
} from './domains/projects/setters'
export {
  listOpenSuggestions,
  type CurationSuggestion,
  type SuggestionLink,
  type SuggestionPayload,
} from './domains/suggestions/getters'
export {
  acceptSuggestion,
  dismissSuggestion,
  type AcceptedSuggestion,
} from './domains/suggestions/setters'

// Tasks
export {
  listTasks,
  getTask,
  listTaskAssignees,
  listAllTaskAssignees,
  TASK_PERSON_ROLE_ASSIGNEE,
  type Task,
  type TaskListItem,
  type ListTasksOptions,
  type TaskAssignee,
} from './domains/tasks/getters'
export {
  isOpenTaskStatus,
  isTaskStale,
  isTaskStatus,
  OPEN_TASK_STATUSES,
  STALE_TASK_DAYS,
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  type TaskStatus,
} from './domains/tasks/lifecycle'
export {
  createTask,
  updateTask,
  completeTask,
  setTaskCompleted,
  setTaskStatus,
  bulkArchiveStaleTasks,
  cancelTasks,
  archiveTask,
  type NewTask,
  type TaskPatch,
} from './domains/tasks/setters'

// Documents
export {
  listDocuments,
  getDocument,
  type Document,
  type ListDocumentsOptions,
} from './domains/documents/getters'
export {
  createDocument,
  updateDocument,
  archiveDocument,
  type NewDocument,
  type DocumentPatch,
} from './domains/documents/setters'

// Interactions
export {
  listInteractions,
  listRecentInteractions,
  listUpcomingEvents,
  getInteraction,
  getInteractionEventDetail,
  listInteractionParticipants,
  listInteractionParticipantRows,
  type Interaction,
  type InteractionTimeframe,
  type InteractionEventBooking,
  type InteractionEventDetail,
  type InteractionEventDetailsRow,
  type InteractionEventFlightSegment,
  type InteractionEventLodgingStay,
  type InteractionParticipant,
  type InteractionParticipantRow,
  type ListInteractionsOptions,
  type ListRecentInteractionsOptions,
  type ListUpcomingEventsOptions,
  type UpcomingEvent,
} from './domains/interactions/getters'
export {
  createInteraction,
  updateInteraction,
  archiveInteraction,
  type NewInteraction,
  type InteractionPatch,
  type InteractionParticipantInput,
} from './domains/interactions/setters'

// Assets
export {
  getAsset,
  getAssetDetail,
  listAssetLinkedRecords,
  type Asset,
  type AssetText,
  type AssetDetail,
} from './domains/assets/getters'

// Organizations
export {
  listOrganizations,
  getOrganization,
  listOrganizationProfiles,
  type Organization,
  type OrganizationProfile,
  type ListOrganizationsOptions,
} from './domains/organizations/getters'
export {
  createOrganization,
  updateOrganization,
  archiveOrganization,
  type NewOrganization,
  type OrganizationPatch,
} from './domains/organizations/setters'

// Import sources and external identities
export {
  listSources,
  getSourceBySlug,
  listExternalIdentitiesForRecord,
  listExternalIdentitySummariesForRecord,
  listRecordProvenanceForRecord,
  getExternalIdentity,
  type Source,
  type ExternalIdentity,
  type ExternalIdentitySummary,
  type RecordProvenanceSummary,
} from './domains/sources/getters'

// Memories
export {
  listMemories,
  getMemory,
  listMemoriesForRecord,
  type Memory,
  type ListMemoriesOptions,
} from './domains/memories/getters'
export {
  createMemory,
  updateMemory,
  archiveMemory,
  unlinkMemoryFromRecord,
  linkMemoryToRecord,
  type CreatedMemory,
  type MemoryLinkInput,
  type NewMemory,
  type MemoryPatch,
} from './domains/memories/setters'

// Linked records (the typed join-table neighborhood of a record)
export { type LinkedRecord, type LinkedTask, type RecordKind } from './domains/relations/types'
export {
  getPersonLinks,
  getOrganizationLinks,
  getProjectLinks,
  getTaskLinks,
  getDocumentLinks,
  getInteractionLinks,
  type PersonLinks,
  type OrganizationLinks,
  type ProjectLinks,
  type TaskLinks,
  type DocumentLinks,
  type InteractionLinks,
} from './domains/relations/getters'
export { unlinkRecords, type LinkRef, type LinkableKind } from './domains/relations/setters'
export {
  getRecordPreview,
  type RecordPreview,
  type RecordPreviewBase,
  type RecordPreviewKind,
  type RecordPreviewMeta,
} from './domains/relations/preview'

// Citations / evidence
export {
  listCitationsForSubject,
  listEvidenceFromDocument,
  type Citation,
  type CitingRecord,
} from './domains/citations/getters'
export {
  updateEvidenceRef,
  removeEvidenceRef,
  type EvidencePatch,
} from './domains/citations/setters'

// Chat
export {
  listConversations,
  getConversation,
  listMessages,
  type ChatConversation,
  type ChatMessage,
  type ChatRole,
  type ChatStatus,
} from './domains/chat/getters'
export {
  createChatId,
  createConversation,
  updateConversationTitle,
  appendChatMessage,
  replaceChatAssistantMessage,
  updateChatMessageSnapshot,
  archiveConversation,
  type ChatMessageSnapshot,
  type ChatAssistantReplacement,
  type ExpectedChatAssistantSnapshot,
  type NewChatConversation,
  type NewChatMessage,
} from './domains/chat/setters'
export {
  CHAT_WRITE_TOOL_NAMES,
  executeChatWriteTool,
  isChatWriteToolName,
  type ChatWriteToolName,
  type ChatWriteToolOutput,
} from './ai/chat/tools'

// Relationship intelligence (derived recency and strength from interactions/tasks)
export {
  recomputeRelationshipIntelligence,
  recomputeAllRelationships,
  type RecomputeOptions,
} from './domains/relationships/recompute'
export {
  relationshipStrength,
  addDays,
  daysBetween,
  STRENGTH_WINDOW_DAYS,
  type RelationshipSignals,
} from './domains/relationships/strength'

// Retrieval (the one shared FTS5 retrieve() contract + global search)
export {
  retrieve,
  searchRecordCandidates,
  globalSearch,
  paletteSearch,
  parseSearchQuery,
  toMatchQuery,
  toLikePattern,
  lexicalScore,
  recencyScore,
  combineScore,
  RECENCY_HALF_LIFE_DAYS,
  RETRIEVABLE_SOURCE_KINDS,
  type RetrievalMode,
  type RetrievalResult,
  type RetrievedChunk,
  type RetrieveOptions,
  type RecordCandidate,
  type RecordCandidateEvidence,
  type RecordCandidateSearchOptions,
  type RecordCandidateSearchResult,
  type RelatedRecordRef,
  type NavigableRecordType,
  type SourceRecordType as RetrievalSourceType,
  type SearchHit,
  type SearchOptions,
  type ParsedSearchQuery,
  type RankInputs,
} from './retrieval'

// Brains (the top-level workspace picker: registry + runtime switching)
export {
  activeBrain,
  createBrain,
  forgetBrain,
  listBrains,
  openBrain,
  renameBrain,
  revealBrain,
  setBrainColor,
  BRAIN_COLOR_IDS,
  DEFAULT_BRAIN_COLOR,
  brainColorSchema,
  brainInfoSchema,
  brainInfoListSchema,
  type BrainColor,
  type BrainInfo,
} from './domains/brains'

// Embeddings (local semantic search: sqlite-vec + llama-cpp-2, desktop runtime)
export {
  EMBEDDING_MODEL_ID,
  EMBEDDING_DIMENSIONS,
  embedStatusSchema,
  byteProgressSchema,
  isEmbedReady,
  isEmbedUnsupported,
  embedStatus,
  embedDatabaseIdentity,
  embeddingDatabaseIdentitiesEqual,
  isEmbeddingDatabaseIdentityCurrent,
  embedEnsure,
  embedQuery,
  embedChunks,
  embedDelete,
  embedClear,
  semanticHits,
  fuseRanked,
  KNN_CANDIDATES,
  MAX_COSINE_DISTANCE,
  RRF_K,
  backfillEmbeddings,
  clearEmbeddings,
  countPending,
  countOrphanEmbeddings,
  pruneOrphanEmbeddings,
  getEmbeddingsStatus,
  isEmbeddingsEnabled,
  setEmbeddingsEnabled,
  getBackfillError,
  setBackfillError,
  getLastBackfillAttemptDay,
  setLastBackfillAttemptDay,
  EMBEDDINGS_ENABLED_KEY,
  EMBEDDINGS_BACKFILL_ERROR_KEY,
  EMBEDDINGS_LAST_BACKFILL_ATTEMPT_DAY_KEY,
  type EmbedStatus,
  type ByteProgress,
  type ChunkToEmbed,
  type EmbeddingDatabaseIdentity,
  type SemanticHitOptions,
  type BackfillOptions,
  type BackfillProgress,
  type BackfillResult,
  type EmbeddingsStatus,
} from './embeddings'

// Live calendar (EventKit filtering, meeting link extraction, and CRM person enrichment)
export {
  isDeclinedByCurrentUser,
  filterDisplayableCalendarEvents,
  extractMeetingUrl,
  cleanCalendarNotes,
  resolveCalendarPeopleByEmail,
  listLiveUpcomingEvents,
  type LiveCalendarAttendee,
  type LiveCalendarEvent,
  type ListLiveUpcomingEventsOptions,
  type ResolvedCalendarPerson,
} from './domains/calendar'

// Settings (typed key/value store backing the model boundary and storage path)
export {
  getSetting,
  getSettingRaw,
  listSettings,
  setSetting,
  deleteSetting,
  CALENDAR_SETTINGS_KEY,
  DEFAULT_CALENDAR_SETTINGS,
  calendarSettingsSchema,
  getCalendarSettings,
  setCalendarSettings,
  defaultSelectedCalendarIds,
  CHAT_MODEL_SELECTION_KEY,
  CHAT_SYSTEM_PROMPT_KEY,
  CHAT_SYSTEM_PROMPT_MAX_LENGTH,
  chatModelSelectionSchema,
  chatSystemPromptSchema,
  normalizeChatSystemPrompt,
  getChatSettings,
  setChatModelSelection,
  setChatSystemPrompt,
  type SettingEntry,
  type CalendarSettings,
  type ChatModelSelection,
  type ChatSettings,
} from './domains/settings'
export {
  DEFAULT_MODEL_SETTINGS,
  getModelSettings,
  setModelSettings,
  updateModelSettings,
  MODEL_PREFERRED_CLI_KEY,
  MODEL_CLI_MODELS_KEY,
  MODEL_CLI_BINARY_PATHS_KEY,
  cliProviderStringMapSchema,
  preferredCliProviderSchema,
  type CliProviderStringMap,
  type ModelSettings,
  type ModelSettingsPatch,
} from './domains/settings/model'

// Native storage path binding (Plan 08)
export { databasePath } from './ipc/storage'

// Destructive-operation maintenance (hard delete + derived-index rebuild + brain health)
export {
  ACTIVE_SOURCE_WINDOW_DAYS,
  MANUAL_SOURCE_SLUGS,
  NON_RECURRING_SOURCE_SLUGS,
  STALE_SOURCE_DAYS,
  SUPERSEDED_SOURCE_SLUGS,
  getBrainHealth,
  hardDeleteRecord,
  rebuildSearchIndexes,
  type BrainHealth,
  type BrainHealthEmbeddings,
  type BrainHealthOptions,
  type BrainHealthSource,
  type DeletableKind,
} from './domains/maintenance'

// AI: CLI-backed model boundary, provider catalog, and model-backed extractor
export {
  setModelProvider,
  getModelProvider,
  getModelStatus,
  ModelUnavailableError,
  createModelExtractor,
  extractJsonObject,
  AI_PROVIDERS,
  aiProvider,
  aiProviderIdSchema,
  cliAiPreferenceSchema,
  aiModelLabel,
  modelContextWindow,
  DEFAULT_CONTEXT_WINDOW,
  resolveActiveCliProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelMessage,
  type ModelCompletion,
  type ModelUsage,
  type ModelStatus,
  type AiProviderId,
  type CliAiPreference,
  type AiProviderInfo,
  type AiModelOption,
  type CliProviderOverride,
  type ResolvedCliProvider,
} from './ai'

// Agent report endpoints (daily brief, plan-day, changes, waiting items)
export {
  getDailyBrief,
  planDay,
  getWaitingItems,
  getChangesSince,
  type DailyBrief,
  type DailyBriefOptions,
  type BriefTask,
  type BriefInteraction,
  type BriefParticipant,
  type BriefRelationshipContext,
  type BriefSource,
  type TaskBucket,
  type PlanDayOptions,
  type ChangedRecord,
} from './reports'
export {
  DAILY_BRIEF_NOTE_KIND,
  DAILY_BRIEF_SUBJECT_TYPE,
  latestDailyBriefNote,
  saveDailyBriefNote,
  type DailyBriefNote,
  type SaveDailyBriefNoteInput,
} from './reports/daily-brief-note'

// Ingestion (paste/import → document/interaction + chunks + links)
export { normalizeText, chunkText, type Chunk, type ChunkOptions } from './ingest/chunk'
export { contentHash } from './ingest/hash'
export {
  ingestDocument,
  ingestInteraction,
  type IngestResult,
  type IngestLinks,
  type IngestDocumentInput,
  type IngestInteractionInput,
} from './ingest/ingest'
export {
  markForExtraction,
  setExtractionHandler,
  type ExtractionHandler,
} from './ingest/extraction-queue'

// Extraction (model output contracts + deterministic merge/apply pipeline)
export {
  MEMORY_KINDS,
  parseExtractionResult,
  validateExtraction,
  extractionResultSchema,
  type MemoryKind,
  type ExtractionResult,
  type ExtractionResultInput,
  type ExtractedPerson,
  type ExtractedOrganization,
  type ExtractedAffiliation,
  type ExtractedProject,
  type ExtractedTask,
  type ExtractedMemory,
  type ExtractedEvidence,
  type MemorySubject,
} from './extraction/contracts'
export {
  matchPerson,
  matchOrganization,
  matchProject,
  type PersonCandidate,
  type OrganizationCandidate,
  type ProjectCandidate,
} from './extraction/match'
export {
  findDates,
  findEmails,
  selectChunks,
  buildExtractionContext,
  type ExtractionContext,
  type ContextChunk,
  type DateHint,
  type SourceRecordType,
} from './extraction/preprocess'
export {
  applyExtraction,
  type ApplyOptions,
  type ApplySource,
  type ApplySummary,
  type Suggestion,
} from './extraction/apply'
export {
  setExtractor,
  getExtractor,
  runExtraction,
  installExtractionPipeline,
  type Extractor,
} from './extraction/extractor'

// Knowledge graph
export {
  getGraph,
  type Graph,
  type GraphNode,
  type GraphEdge,
  type GraphNodeKind,
  type GraphEdgeKind,
} from './graph/getters'

// Seed / demo data
export { seedDemoData, type SeedResult } from './seed/seed'

// Chat AI: read-only tools and system prompt builder
export {
  buildChatTools,
  type BuildChatToolsOptions,
  type ChatRecordDetailBudget,
  type ChatTools,
} from './ai/chat/tools'
export { buildChatSystemPrompt, type ChatSystemPromptInput } from './ai/chat/system-prompt'
export {
  loadChatBrainOverview,
  type ChatBrainOverview,
  type ChatBrainFacet,
  type ChatBrainTag,
  type ChatBrainSelf,
} from './ai/chat/brain-overview'
export {
  fitChatMessagesToContextWindow,
  estimateChatMessageTokens,
  ELIDED_CHAT_TOOL_RESULT,
  type ChatContextWindowOptions,
} from './ai/chat/context-window'
