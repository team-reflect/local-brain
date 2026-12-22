import type { QueryClient } from '@tanstack/react-query'
import {
  backfillEmbeddings,
  clearEmbeddings,
  embedDatabaseIdentity,
  embedEnsure,
  isAppError,
  isEmbedReady,
  isEmbeddingDatabaseIdentityCurrent,
  localDateString,
  setBackfillError,
  setLastBackfillAttemptDay,
  type BrainInfo,
  type DatabaseIdentity,
  type EmbeddingsStatus,
} from '@local-brain/core'
import { runExclusiveBackfill } from './embeddings-coordinator'
import { queryKeys } from './queries/keys'
import { errorMessage } from './utils'

/** Avoid a tight success loop if chunks keep changing while a pass is running. */
export const AUTOMATIC_BACKFILL_COOLDOWN_MS = 1_000
/**
 * Cheap steady-state discovery poll for writes made outside this renderer
 * (principally the `brain` CLI). `getEmbeddingsStatus` compares stored chunk
 * hashes in SQLite, so this does not load or hash chunk text.
 */
export const EMBEDDINGS_CATCH_UP_REFETCH_MS = 60 * 1000

let activeBackfills = 0

/** Return the number of currently active embedding backfills (automatic or manual). */
export function activeBackfillCount(): number {
  return activeBackfills
}

/** @internal Reset active backfill counter between test runs. */
export function resetActiveBackfillsState(): void {
  activeBackfills = 0
}

/** Track an in-flight embedding backfill so status polling stays active until it settles. */
export function withBackfillActive<T>(run: () => Promise<T>): Promise<T> {
  activeBackfills += 1
  return run().finally(() => {
    activeBackfills = Math.max(0, activeBackfills - 1)
  })
}

/**
 * Whether a backfill failed only because another connection (usually the `brain`
 * CLI) held the write lock. That clears by itself, so it must never become the
 * sticky error that stops automatic indexing. Matches on text because Rust
 * reports every SQLite failure with the same `io` kind.
 */
export function isDatabaseLockedMessage(message: string): boolean {
  return /database.*is locked/i.test(message)
}

export interface GuardedBackfillOptions {
  /** Whether to call `embedEnsure()` and require `ready` before backfilling. */
  ensureReady?: boolean
  /** Human-readable action name used in not-ready error messages. */
  actionLabel?: 'backfill' | 'rebuild'
  /** Wipe existing vectors before backfilling (rebuild mode). */
  clearBeforeBackfill?: boolean
  /** Record today's attempt day key before backfilling. */
  recordAttemptDay?: string
  /** Clear sticky backfill error before vs. after a clean pass. */
  clearErrorBefore?: boolean
  /** Rethrow backfill execution errors after persisting sticky error (manual mode). */
  rethrowOnError?: boolean
  /** Cooperative abort check evaluated between batches and before commits. */
  isStale?: () => boolean
  /** Pace background batches so interactive queries stay responsive. */
  pace?: boolean
}

async function isIdentityStale(
  identity: DatabaseIdentity,
  isStale?: () => boolean,
): Promise<boolean> {
  return Boolean(isStale?.()) || !(await isEmbeddingDatabaseIdentityCurrent(identity))
}

/**
 * Shared exclusive backfill pipeline used by automatic catch-up, manual
 * backfill, and full index rebuilds. Captures one database identity, runs
 * through {@link runExclusiveBackfill}, honors cooperative staleness, and
 * persists sticky backfill errors atomically inside the lock. A transient
 * database lock rejects without being persisted, so the caller can retry.
 */
export async function runGuardedBackfill(options: GuardedBackfillOptions = {}): Promise<void> {
  await withBackfillActive(async () => {
    const identity = await embedDatabaseIdentity()
    if (options.ensureReady) {
      const status = await embedEnsure()
      if (!isEmbedReady(status)) {
        const verb = options.actionLabel ?? 'backfill'
        throw new Error(
          status.status === 'unsupported'
            ? 'Semantic search is not supported on this device.'
            : status.status === 'failed'
              ? `Embedding model failed to load: ${status.message}`
              : `Embedding model is still loading; ${verb} once it is ready.`,
        )
      }
    }
    if (options.isStale?.()) return
    if (options.ensureReady && !(await isEmbeddingDatabaseIdentityCurrent(identity))) return

    await runExclusiveBackfill(async () => {
      if (await isIdentityStale(identity, options.isStale)) return
      try {
        if (options.clearErrorBefore) {
          await setBackfillError(null, identity)
        }
        if (options.recordAttemptDay !== undefined) {
          await setLastBackfillAttemptDay(options.recordAttemptDay, identity)
        }
        if (options.clearBeforeBackfill) {
          await clearEmbeddings(identity)
          if (await isIdentityStale(identity, options.isStale)) return
        }
        await backfillEmbeddings({
          databaseIdentity: identity,
          ...(options.isStale === undefined ? {} : { isStale: options.isStale }),
          ...(options.pace === undefined ? {} : { pace: options.pace }),
        })
        if (!options.clearErrorBefore) {
          if (await isIdentityStale(identity, options.isStale)) return
          await setBackfillError(null, identity)
        }
      } catch (error: unknown) {
        if (options.rethrowOnError && isAppError(error) && error.kind === 'stale') return
        if (!options.rethrowOnError && (await isIdentityStale(identity, options.isStale))) return
        if (isDatabaseLockedMessage(errorMessage(error))) throw error
        try {
          await setBackfillError(errorMessage(error), identity)
        } catch (settingsError: unknown) {
          if (options.rethrowOnError && isAppError(settingsError) && settingsError.kind === 'stale') {
            return
          }
          if (!options.rethrowOnError && (await isIdentityStale(identity, options.isStale))) {
            return
          }
          throw settingsError
        }
        if (options.rethrowOnError) throw error
      }
    })
  })
}

export interface EmbeddingsSyncController {
  sync: (data: EmbeddingsStatus | undefined) => void
  dispose: () => void
}

/**
 * Create a headless controller coordinating automatic embedding runtime
 * initialization, throttled incremental backfill, and post-mutation catch-up.
 */
export function createEmbeddingsSyncController(
  queryClient: QueryClient,
  onRetryRequested: () => void,
): EmbeddingsSyncController {
  const activeBrainKey = queryKeys.activeBrain()
  const statusKey = queryKeys.embeddingsStatus()

  let disposed = false
  let ensuring = false
  let backfilling = false
  let automaticEnsureBlocked = false
  let automaticBackfillBlocked = false
  let nextAutomaticAttemptAt = 0
  let retryTimer: ReturnType<typeof window.setTimeout> | null = null

  const clearAutomaticRetry = (): void => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const scheduleAutomaticRetry = (delayMs: number): void => {
    if (disposed) return
    clearAutomaticRetry()
    retryTimer = window.setTimeout(() => {
      retryTimer = null
      if (disposed) return
      automaticBackfillBlocked = false
      onRetryRequested()
    }, delayMs)
  }

  // Subscribe to chunk-affecting mutations so renderer writes trigger immediate
  // catch-up without wasting status reads on CLI/skill/first-run/UI mutations.
  const unsubscribeMutations = queryClient.getMutationCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return
    if (event.mutation.options.meta?.['affectsChunks'] === false) return
    void queryClient.invalidateQueries({ queryKey: statusKey })
  })

  const sync = (data: EmbeddingsStatus | undefined): void => {
    if (disposed) return
    if (!data || !data.enabled || data.runtime.status === 'unsupported') {
      automaticEnsureBlocked = false
      automaticBackfillBlocked = false
      clearAutomaticRetry()
      return
    }
    if (data.runtime.status !== 'uninitialized') automaticEnsureBlocked = false
    if ((data.pending === 0 && data.orphaned === 0) || data.backfillError) {
      automaticBackfillBlocked = false
      clearAutomaticRetry()
    }

    if (
      data.runtime.status === 'uninitialized' &&
      !ensuring &&
      !automaticEnsureBlocked
    ) {
      ensuring = true
      const settleEnsure = (blocked: boolean): void => {
        automaticEnsureBlocked = blocked
        ensuring = false
        if (!disposed) {
          void queryClient.invalidateQueries({ queryKey: statusKey })
        }
      }
      void embedEnsure().then(
        () => settleEnsure(false),
        () => settleEnsure(true),
      )
      return
    }

    const today = localDateString()
    if (
      data.runtime.status === 'ready' &&
      (data.pending > 0 || data.orphaned > 0) &&
      !data.backfillError &&
      !backfilling &&
      !automaticBackfillBlocked
    ) {
      const delay = nextAutomaticAttemptAt - Date.now()
      if (delay > 0) {
        if (retryTimer === null) {
          scheduleAutomaticRetry(delay)
        }
        return
      }

      clearAutomaticRetry()
      backfilling = true
      const expectedDatabasePath =
        queryClient.getQueryData<BrainInfo>(activeBrainKey)?.databasePath
      const isStale = (): boolean => {
        const activeDatabasePath =
          queryClient.getQueryData<BrainInfo>(activeBrainKey)?.databasePath
        return (
          disposed ||
          (expectedDatabasePath !== undefined && activeDatabasePath !== expectedDatabasePath) ||
          queryClient.getQueryData<EmbeddingsStatus>(statusKey)?.enabled === false
        )
      }
      nextAutomaticAttemptAt = Date.now() + AUTOMATIC_BACKFILL_COOLDOWN_MS

      const backfill = runGuardedBackfill({
        recordAttemptDay: today,
        clearErrorBefore: false,
        rethrowOnError: false,
        isStale,
        pace: true,
      })
      void queryClient.invalidateQueries({ queryKey: statusKey })

      void backfill.then(
        () => {
          automaticBackfillBlocked = false
          backfilling = false
          if (disposed) return
          void queryClient.invalidateQueries({ queryKey: statusKey })
          scheduleAutomaticRetry(AUTOMATIC_BACKFILL_COOLDOWN_MS)
        },
        () => {
          automaticBackfillBlocked = true
          backfilling = false
          if (disposed) return
          scheduleAutomaticRetry(EMBEDDINGS_CATCH_UP_REFETCH_MS)
        },
      )
    }
  }

  const dispose = (): void => {
    disposed = true
    clearAutomaticRetry()
    unsubscribeMutations()
  }

  return { sync, dispose }
}
