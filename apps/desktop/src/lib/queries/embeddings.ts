import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  embedDatabaseIdentity,
  embedEnsure,
  getEmbeddingsStatus,
  localDateString,
  setBackfillError,
  setEmbeddingsEnabled,
  setLastBackfillAttemptDay,
  type BrainInfo,
  type EmbeddingsStatus,
} from '@local-brain/core'
import {
  activeBackfillCount,
  EMBEDDINGS_CATCH_UP_REFETCH_MS,
  isDatabaseLockedMessage,
  runGuardedBackfill,
} from '../embeddings-sync-controller'
import { queryKeys } from './keys'

export { EMBEDDINGS_CATCH_UP_REFETCH_MS, withBackfillActive } from '../embeddings-sync-controller'

/**
 * Semantic-search settings hooks (Reflect-embeddings port). The status query
 * polls while the model is loading or a backfill is in flight so the progress
 * bar and indexed count stay live; the mutations drive enable/disable and a
 * full rebuild. The heavy work (download, backfill) runs via `EmbeddingsSync`.
 */

export const EMBEDDINGS_STATUS_KEY = queryKeys.embeddingsStatus()

/** Fast poll while the model downloads/loads. */
const ACTIVE_REFETCH_MS = 1500

/** Return the local `YYYY-MM-DD` date key used for daily backfill markers. */
export function todayLocalDayKey(now: Date = new Date()): string {
  return localDateString(now)
}

/**
 * Decide the status poll cadence from the latest status. Extracted (and exported)
 * so the polling contract can be tested directly without a live React Query timer.
 */
export function embeddingsRefetchInterval(data: EmbeddingsStatus | undefined): number | false {
  if (!data || !data.enabled) return false
  // Never poll an unsupported platform (e.g. Intel macOS or CPUs without AVX2).
  if (data.runtime.status === 'unsupported') return false
  // Don't fast-poll a `failed` runtime or a runtime whose last backfill threw:
  // pending never drains on its own in either case, and `EmbeddingsSync` no
  // longer auto-retries the load or the backfill. Recovery comes from an
  // explicit user action (re-enable / rebuild), whose mutation invalidates
  // this query (and clears the sticky backfill error first).
  if (data.runtime.status === 'failed' || data.backfillError) return false
  if (data.runtime.status === 'loading') return ACTIVE_REFETCH_MS
  if (activeBackfillCount() > 0 && (data.pending > 0 || data.orphaned > 0)) {
    return ACTIVE_REFETCH_MS
  }
  return EMBEDDINGS_CATCH_UP_REFETCH_MS
}

/**
 * Read the status, ignoring a database lock that an earlier version stored as a
 * permanent failure; the next clean pass clears it from settings.
 */
async function readEmbeddingsStatus(): Promise<EmbeddingsStatus> {
  const status = await getEmbeddingsStatus()
  return status.backfillError !== null && isDatabaseLockedMessage(status.backfillError)
    ? { ...status, backfillError: null }
    : status
}

export function useEmbeddingsStatus() {
  return useQuery({
    queryKey: EMBEDDINGS_STATUS_KEY,
    queryFn: readEmbeddingsStatus,
    refetchInterval: (query) => embeddingsRefetchInterval(query.state.data),
    refetchIntervalInBackground: true,
  })
}

/**
 * Turn semantic search on/off. Enabling also kicks off the model load and stays
 * pending until it settles, so a rejected load surfaces as the mutation's error.
 */
export function useSetEmbeddingsEnabled() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (enabled: boolean) => {
      const identity = await embedDatabaseIdentity()
      await setEmbeddingsEnabled(enabled, identity)
      if (enabled) {
        await setBackfillError(null, identity)
        await setLastBackfillAttemptDay(null, identity)
        // `embedEnsure` resolves only after the whole model download. Show the
        // committed state now: `loading` starts the fast poll that reports real
        // progress. An older in-flight read must not overwrite it.
        await queryClient.cancelQueries({ queryKey: EMBEDDINGS_STATUS_KEY })
        queryClient.setQueryData<EmbeddingsStatus>(EMBEDDINGS_STATUS_KEY, (current) =>
          current && {
            ...current,
            enabled: true,
            backfillError: null,
            lastBackfillAttemptDay: null,
            runtime:
              current.runtime.status === 'uninitialized' || current.runtime.status === 'failed'
                ? { status: 'loading' }
                : current.runtime,
          },
        )
        await embedEnsure()
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: EMBEDDINGS_STATUS_KEY }),
    meta: { affectsChunks: false },
  })
}

/** Optional hooks for a rebuild (kept symmetric with the incremental backfill). */
export interface RebuildOptions {
  /**
   * Abort the rebuild's backfill cooperatively between batches — e.g. semantic
   * search was disabled mid-rebuild.
   */
  isStale?: () => boolean
}

export interface BackfillNowOptions {
  /**
   * Abort the backfill cooperatively between batches — e.g. semantic search was
   * disabled mid-run.
   */
  isStale?: () => boolean
}

/**
 * Non-destructive manual backfill: embed pending chunks without wiping vectors.
 * This bypasses the daily automatic cap, but records today's day key so the
 * automatic coordinator does not immediately repeat the same work.
 */
export async function backfillEmbeddingsNow(options: BackfillNowOptions = {}): Promise<void> {
  await runGuardedBackfill({
    ensureReady: true,
    actionLabel: 'backfill',
    clearErrorBefore: true,
    recordAttemptDay: todayLocalDayKey(),
    rethrowOnError: true,
    ...(options.isStale === undefined ? {} : { isStale: options.isStale }),
  })
}

/**
 * Wipe and rebuild every vector (model change / repair).
 * Brings the runtime up first and only clears the existing projection once the
 * model is confirmed `ready`.
 */
export async function rebuildEmbeddings(options: RebuildOptions = {}): Promise<void> {
  await runGuardedBackfill({
    ensureReady: true,
    actionLabel: 'rebuild',
    clearErrorBefore: true,
    clearBeforeBackfill: true,
    rethrowOnError: true,
    ...(options.isStale === undefined ? {} : { isStale: options.isStale }),
  })
}

function makeManualStaleGuard(
  queryClient: ReturnType<typeof useQueryClient>,
): () => boolean {
  const activeBrainKey = queryKeys.activeBrain()
  const expectedDatabasePath = queryClient.getQueryData<BrainInfo>(activeBrainKey)?.databasePath
  return () => {
    const activeDatabasePath = queryClient.getQueryData<BrainInfo>(activeBrainKey)?.databasePath
    return (
      activeDatabasePath !== expectedDatabasePath ||
      queryClient.getQueryData<EmbeddingsStatus>(EMBEDDINGS_STATUS_KEY)?.enabled === false
    )
  }
}

/** Wipe and rebuild every vector (model change / repair). */
export function useRebuildEmbeddings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => {
      const promise = rebuildEmbeddings({ isStale: makeManualStaleGuard(queryClient) })
      void queryClient.invalidateQueries({ queryKey: EMBEDDINGS_STATUS_KEY })
      return promise
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: EMBEDDINGS_STATUS_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.brainHealth() }),
      ])
    },
    meta: { affectsChunks: false },
  })
}

/** Non-destructive manual backfill of pending vectors. */
export function useBackfillEmbeddingsNow() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => {
      const promise = backfillEmbeddingsNow({ isStale: makeManualStaleGuard(queryClient) })
      void queryClient.invalidateQueries({ queryKey: EMBEDDINGS_STATUS_KEY })
      return promise
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: EMBEDDINGS_STATUS_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.brainHealth() }),
      ])
    },
    meta: { affectsChunks: false },
  })
}
