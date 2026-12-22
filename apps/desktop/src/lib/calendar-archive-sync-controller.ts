import type { QueryClient, QueryKey } from '@tanstack/react-query'
import {
  activeDatabaseIdentity,
  archiveCompletedCalendarEvents,
  subscribeCalendarChanged,
  type BrainInfo,
  type DatabaseIdentity,
} from '@local-brain/core'
import { queryKeys } from './queries/keys'

/** Short settle delay after opening a brain so initial Today rendering stays snappy. */
export const CALENDAR_ARCHIVE_INITIAL_DELAY_MS = 2_500

/** Debounce window for native EventKit `calendar:changed` notifications. */
export const CALENDAR_ARCHIVE_CHANGE_DEBOUNCE_MS = 5_000

/** Periodic catch-up cadence so recently finished meetings archive without an app restart. */
export const CALENDAR_ARCHIVE_INTERVAL_MS = 30 * 60 * 1_000

/** Query keys affected when completed Apple Calendar events are archived into SQLite. */
const CALENDAR_ARCHIVE_INVALIDATION_KEYS: readonly QueryKey[] = [
  queryKeys.brainHealth(),
  queryKeys.interactions(),
  ['interaction'],
  queryKeys.people(),
  ['person'],
  queryKeys.personRelationships(),
  queryKeys.personConnections(),
  queryKeys.introPaths(),
  queryKeys.paletteSearch(),
  queryKeys.recordPreview(),
  queryKeys.graph(),
  queryKeys.embeddingsStatus(),
]

let archiveQueueTail: Promise<unknown> = Promise.resolve()

/**
 * Serialize calendar archival passes process-wide in the renderer so automatic
 * background archival and manual "Archive now" runs never overlap on the same
 * EventKit window and SQLite writes.
 */
export function runExclusiveCalendarArchive<T>(fn: () => Promise<T>): Promise<T> {
  const run = archiveQueueTail.then(fn, fn)
  archiveQueueTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * Invalidate every desktop query affected by newly archived calendar events,
 * including `embeddings-status` so `EmbeddingsSync` indexes the new chunks.
 */
export async function invalidateCalendarArchiveQueries(queryClient: QueryClient): Promise<void> {
  await Promise.all(
    CALENDAR_ARCHIVE_INVALIDATION_KEYS.map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  )
}

async function isSameActiveBrainIdentity(expected: DatabaseIdentity): Promise<boolean> {
  try {
    const current = await activeDatabaseIdentity()
    return (
      current.databasePath === expected.databasePath && current.generation === expected.generation
    )
  } catch {
    return false
  }
}

export interface CalendarArchiveSyncControllerOptions {
  /** Override initial settle delay (defaults to {@link CALENDAR_ARCHIVE_INITIAL_DELAY_MS}). */
  initialDelayMs?: number
  /** Override `calendar:changed` debounce delay (defaults to {@link CALENDAR_ARCHIVE_CHANGE_DEBOUNCE_MS}). */
  changeDebounceMs?: number
  /** Override periodic sweep interval (defaults to {@link CALENDAR_ARCHIVE_INTERVAL_MS}). */
  intervalMs?: number
}

export interface CalendarArchiveSyncController {
  /** Enable or pause background archival scheduling and EventKit change listening. */
  setActive: (active: boolean) => void
  /** Cancel all pending timers, unsubscribe EventKit events, and ignore in-flight results. */
  dispose: () => void
}

/**
 * Create a headless controller coordinating background archival of completed
 * Apple Calendar events into SQLite. Runs single-flight passes on brain open
 * (after a short settle delay), on debounced EventKit `calendar:changed`
 * notifications, and on a calm periodic interval.
 */
export function createCalendarArchiveSyncController(
  queryClient: QueryClient,
  options: CalendarArchiveSyncControllerOptions = {},
): CalendarArchiveSyncController {
  const initialDelayMs = options.initialDelayMs ?? CALENDAR_ARCHIVE_INITIAL_DELAY_MS
  const changeDebounceMs = options.changeDebounceMs ?? CALENDAR_ARCHIVE_CHANGE_DEBOUNCE_MS
  const intervalMs = options.intervalMs ?? CALENDAR_ARCHIVE_INTERVAL_MS
  const activeBrainKey = queryKeys.activeBrain()

  let disposed = false
  let active = false
  let epoch = 0
  let inFlight = false
  let rerunAfterInFlight = false

  let initialTimer: ReturnType<typeof window.setTimeout> | null = null
  let changeDebounceTimer: ReturnType<typeof window.setTimeout> | null = null
  let intervalTimer: ReturnType<typeof window.setInterval> | null = null
  let unlistenCalendarChanged: (() => void) | null = null

  const clearTimers = (): void => {
    if (initialTimer !== null) {
      window.clearTimeout(initialTimer)
      initialTimer = null
    }
    if (changeDebounceTimer !== null) {
      window.clearTimeout(changeDebounceTimer)
      changeDebounceTimer = null
    }
    if (intervalTimer !== null) {
      window.clearInterval(intervalTimer)
      intervalTimer = null
    }
  }

  const clearListener = (): void => {
    const disposeListener = unlistenCalendarChanged
    unlistenCalendarChanged = null
    disposeListener?.()
  }

  const triggerRun = (coalesceIfBusy: boolean): void => {
    if (disposed || !active) return
    if (inFlight) {
      if (coalesceIfBusy) {
        rerunAfterInFlight = true
      }
      return
    }

    inFlight = true
    const runEpoch = epoch
    const expectedDatabasePath =
      queryClient.getQueryData<BrainInfo>(activeBrainKey)?.databasePath

    const isStale = (): boolean => {
      if (disposed || !active || runEpoch !== epoch) return true
      if (expectedDatabasePath === undefined) return false
      const currentDatabasePath =
        queryClient.getQueryData<BrainInfo>(activeBrainKey)?.databasePath
      return currentDatabasePath !== expectedDatabasePath
    }

    const executePass = async (): Promise<void> => {
      const identity = await activeDatabaseIdentity()
      if (isStale()) return
      if (expectedDatabasePath !== undefined && identity.databasePath !== expectedDatabasePath) {
        return
      }

      let needsRefresh = false
      try {
        const result = await runExclusiveCalendarArchive(async () => {
          if (isStale()) return null
          return archiveCompletedCalendarEvents({
            expectedIdentity: identity,
            onEventArchived: () => {
              needsRefresh = true
            },
            onRelationshipsRecomputed: (count) => {
              if (count > 0) needsRefresh = true
            },
          })
        })
        if (result && result.archived > 0) {
          needsRefresh = true
        }
      } finally {
        if (
          needsRefresh &&
          !disposed &&
          (await isSameActiveBrainIdentity(identity))
        ) {
          await invalidateCalendarArchiveQueries(queryClient)
        }
      }
    }

    void executePass()
      .catch(() => {
        // Background archival degrades silently without unhandled promise rejections.
      })
      .finally(() => {
        inFlight = false
        const shouldRerun = rerunAfterInFlight && !disposed && active
        rerunAfterInFlight = false
        if (shouldRerun) {
          triggerRun(false)
        }
      })
  }

  const scheduleDebouncedChangeRun = (): void => {
    if (disposed || !active) return
    if (changeDebounceTimer !== null) {
      window.clearTimeout(changeDebounceTimer)
    }
    changeDebounceTimer = window.setTimeout(() => {
      changeDebounceTimer = null
      triggerRun(true)
    }, changeDebounceMs)
  }

  const deactivate = (): void => {
    active = false
    epoch += 1
    rerunAfterInFlight = false
    clearTimers()
    clearListener()
  }

  const activate = (): void => {
    active = true
    epoch += 1
    const activationEpoch = epoch
    rerunAfterInFlight = false
    clearTimers()
    clearListener()

    initialTimer = window.setTimeout(() => {
      initialTimer = null
      triggerRun(true)
    }, initialDelayMs)

    intervalTimer = window.setInterval(() => {
      triggerRun(false)
    }, intervalMs)

    void subscribeCalendarChanged(() => {
      if (disposed || !active || activationEpoch !== epoch) return
      scheduleDebouncedChangeRun()
    })
      .then((unlisten) => {
        if (disposed || !active || activationEpoch !== epoch) {
          unlisten()
        } else {
          unlistenCalendarChanged = unlisten
        }
      })
      .catch(() => {
        // Subscription failures degrade cleanly to initial + periodic archival passes.
      })
  }

  const setActive = (nextActive: boolean): void => {
    if (disposed) return
    if (nextActive === active) return
    if (nextActive) {
      activate()
    } else {
      deactivate()
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    deactivate()
  }

  return { setActive, dispose }
}
