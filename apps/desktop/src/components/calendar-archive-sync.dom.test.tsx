// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render } from '@testing-library/react'
import type {
  ArchiveCompletedCalendarEventsOptions,
  ArchiveCompletedCalendarEventsResult,
  BrainInfo,
  CalendarAuthorizationStatus,
  CalendarSettings,
  DatabaseIdentity,
} from '@local-brain/core'
import {
  CALENDAR_ARCHIVE_CHANGE_DEBOUNCE_MS,
  CALENDAR_ARCHIVE_INITIAL_DELAY_MS,
  CALENDAR_ARCHIVE_INTERVAL_MS,
} from '../lib/calendar-archive-sync-controller'
import { queryKeys } from '../lib/queries/keys'
import { CalendarArchiveSync } from './calendar-archive-sync'

const mocks = vi.hoisted(() => ({
  authStatus: 'fullAccess' as CalendarAuthorizationStatus,
  settings: {
    enabled: true,
    selectedCalendarIds: ['cal-work'],
    archivePastEvents: true,
  } as CalendarSettings,
  identity: { databasePath: '/test/brain.sqlite', generation: 1 } as DatabaseIdentity,
  archiveCompletedCalendarEvents: vi.fn<
    (options?: ArchiveCompletedCalendarEventsOptions) => Promise<ArchiveCompletedCalendarEventsResult>
  >(),
  changeListeners: new Set<() => void>(),
  unlistenCalls: 0,
}))

vi.mock('@local-brain/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@local-brain/core')>()
  return {
    ...actual,
    getCalendarAuthorizationStatus: () => Promise.resolve(mocks.authStatus),
    getCalendarSettings: () => Promise.resolve(mocks.settings),
    activeDatabaseIdentity: () => Promise.resolve(mocks.identity),
    archiveCompletedCalendarEvents: (options?: ArchiveCompletedCalendarEventsOptions) =>
      mocks.archiveCompletedCalendarEvents(options),
    subscribeCalendarChanged: (handler: () => void) => {
      mocks.changeListeners.add(handler)
      return Promise.resolve(() => {
        mocks.unlistenCalls += 1
        mocks.changeListeners.delete(handler)
      })
    },
  }
})

function makeResult(
  overrides: Partial<ArchiveCompletedCalendarEventsResult> = {},
): ArchiveCompletedCalendarEventsResult {
  return {
    status: 'archived',
    scanned: 2,
    archived: 0,
    skippedNoise: 1,
    skippedDuplicate: 1,
    archivedIds: [],
    ...overrides,
  }
}

function makeBrain(databasePath: string): BrainInfo {
  return {
    rootPath: databasePath.replace(/\/brain\.sqlite$/, ''),
    databasePath,
    assetsPath: `${databasePath}.assets`,
    name: 'Test brain',
    color: 'blue',
    createdMs: 0,
    lastOpenedMs: 0,
    isActive: true,
    schemaVersion: 1,
  }
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
    },
  })
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

describe('CalendarArchiveSync', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.authStatus = 'fullAccess'
    mocks.settings = {
      enabled: true,
      selectedCalendarIds: ['cal-work'],
      archivePastEvents: true,
    }
    mocks.identity = { databasePath: '/test/brain.sqlite', generation: 1 }
    mocks.archiveCompletedCalendarEvents.mockReset()
    mocks.archiveCompletedCalendarEvents.mockResolvedValue(makeResult())
    mocks.changeListeners.clear()
    mocks.unlistenCalls = 0
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('does not archive when calendar is disabled, archivePastEvents is false, or auth is not fullAccess', async () => {
    const cases: Array<{
      auth: CalendarAuthorizationStatus
      settings: CalendarSettings
    }> = [
      {
        auth: 'fullAccess',
        settings: { enabled: false, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      },
      {
        auth: 'fullAccess',
        settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: false },
      },
      {
        auth: 'denied',
        settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      },
      {
        auth: 'notDetermined',
        settings: { enabled: true, selectedCalendarIds: ['cal-work'], archivePastEvents: true },
      },
    ]

    for (const testCase of cases) {
      mocks.authStatus = testCase.auth
      mocks.settings = testCase.settings
      const client = createTestQueryClient()
      const view = render(
        <QueryClientProvider client={client}>
          <CalendarArchiveSync />
        </QueryClientProvider>,
      )

      await flushMicrotasks()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INTERVAL_MS + 1_000)
      })

      expect(mocks.archiveCompletedCalendarEvents).not.toHaveBeenCalled()
      expect(mocks.changeListeners.size).toBe(0)
      view.unmount()
    }
  })

  it('waits for the initial settle delay, pins identity, and invalidates queries when archived > 0', async () => {
    mocks.archiveCompletedCalendarEvents.mockResolvedValueOnce(
      makeResult({ archived: 2, archivedIds: ['int-1', 'int-2'] }),
    )
    const client = createTestQueryClient()
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')

    const view = render(
      <QueryClientProvider client={client}>
        <CalendarArchiveSync />
      </QueryClientProvider>,
    )

    await flushMicrotasks()

    // Before the settle delay elapses, archival has not fired yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INITIAL_DELAY_MS - 100)
    })
    expect(mocks.archiveCompletedCalendarEvents).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    await flushMicrotasks()

    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledWith({
      expectedIdentity: { databasePath: '/test/brain.sqlite', generation: 1 },
      onEventArchived: expect.any(Function),
      onRelationshipsRecomputed: expect.any(Function),
    })

    const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)
    expect(invalidatedKeys).toContainEqual(queryKeys.brainHealth())
    expect(invalidatedKeys).toContainEqual(queryKeys.interactions())
    expect(invalidatedKeys).toContainEqual(queryKeys.people())
    expect(invalidatedKeys).toContainEqual(queryKeys.embeddingsStatus())
    expect(invalidatedKeys).toContainEqual(queryKeys.personRelationships())
    expect(invalidatedKeys).toContainEqual(queryKeys.personConnections())
    expect(invalidatedKeys).toContainEqual(queryKeys.introPaths())

    view.unmount()
  })

  it('does not invalidate queries when a pass archives 0 events', async () => {
    mocks.archiveCompletedCalendarEvents.mockResolvedValue(makeResult({ archived: 0 }))
    const client = createTestQueryClient()
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')

    const view = render(
      <QueryClientProvider client={client}>
        <CalendarArchiveSync />
      </QueryClientProvider>,
    )

    await flushMicrotasks()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INITIAL_DELAY_MS)
    })
    await flushMicrotasks()

    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)
    expect(invalidateSpy).not.toHaveBeenCalled()

    view.unmount()
  })

  it('debounces rapid calendar:changed notifications and runs periodically on the 30-minute cadence', async () => {
    const client = createTestQueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <CalendarArchiveSync />
      </QueryClientProvider>,
    )

    await flushMicrotasks()
    expect(mocks.changeListeners.size).toBe(1)

    // Initial settle pass completes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INITIAL_DELAY_MS)
    })
    await flushMicrotasks()
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)

    // Burst of three calendar:changed events within the debounce window -> single debounced pass.
    const emitChanged = (): void => {
      for (const listener of mocks.changeListeners) listener()
    }
    act(() => emitChanged())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    act(() => emitChanged())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    act(() => emitChanged())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_CHANGE_DEBOUNCE_MS - 100)
    })
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    await flushMicrotasks()
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(2)

    // Periodic interval triggers another calm sweep.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INTERVAL_MS)
    })
    await flushMicrotasks()
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(3)

    view.unmount()
  })

  it('serializes overlapping runs single-flight and coalesces mid-flight calendar:changed triggers', async () => {
    let resolveFirst: ((result: ArchiveCompletedCalendarEventsResult) => void) | null = null
    let inFlightCount = 0
    let maxConcurrent = 0

    mocks.archiveCompletedCalendarEvents.mockImplementation(
      () =>
        new Promise<ArchiveCompletedCalendarEventsResult>((resolve) => {
          inFlightCount += 1
          maxConcurrent = Math.max(maxConcurrent, inFlightCount)
          if (mocks.archiveCompletedCalendarEvents.mock.calls.length === 1) {
            resolveFirst = (result) => {
              inFlightCount -= 1
              resolve(result)
            }
          } else {
            inFlightCount -= 1
            resolve(makeResult({ archived: 1, archivedIds: ['int-followup'] }))
          }
        }),
    )

    const client = createTestQueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <CalendarArchiveSync />
      </QueryClientProvider>,
    )

    await flushMicrotasks()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INITIAL_DELAY_MS)
    })
    await flushMicrotasks()
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)

    // Emit calendar:changed and let its debounce expire while the first pass is still running.
    for (const listener of mocks.changeListeners) listener()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_CHANGE_DEBOUNCE_MS)
    })
    // Also advance past a periodic tick while still in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INTERVAL_MS)
    })

    // Still strictly single-flight: no second pass started concurrently.
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)
    expect(maxConcurrent).toBe(1)

    // Finish the first pass; exactly one coalesced follow-up pass runs.
    await act(async () => {
      resolveFirst?.(makeResult({ archived: 0 }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(2)
    expect(maxConcurrent).toBe(1)

    view.unmount()
  })

  it('ignores stale in-flight archival results when the active brain changes mid-pass', async () => {
    let resolvePass: ((result: ArchiveCompletedCalendarEventsResult) => void) | null = null
    mocks.archiveCompletedCalendarEvents.mockImplementationOnce(
      () =>
        new Promise<ArchiveCompletedCalendarEventsResult>((resolve) => {
          resolvePass = resolve
        }),
    )

    const client = createTestQueryClient()
    client.setQueryData(queryKeys.activeBrain(), makeBrain('/test/brain.sqlite'))
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')

    const view = render(
      <QueryClientProvider client={client}>
        <CalendarArchiveSync />
      </QueryClientProvider>,
    )

    await flushMicrotasks()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INITIAL_DELAY_MS)
    })
    await flushMicrotasks()
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)

    // Simulate switching to another brain before the pass resolves.
    mocks.identity = { databasePath: '/test/other-brain.sqlite', generation: 2 }
    client.setQueryData(queryKeys.activeBrain(), makeBrain('/test/other-brain.sqlite'))

    await act(async () => {
      resolvePass?.(makeResult({ archived: 3, archivedIds: ['a', 'b', 'c'] }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(invalidateSpy).not.toHaveBeenCalled()
    view.unmount()
  })

  it('swallows archival errors cleanly and disposes timers and listeners on unmount', async () => {
    mocks.archiveCompletedCalendarEvents
      .mockRejectedValueOnce(new Error('transient EventKit error'))
      .mockResolvedValueOnce(makeResult({ archived: 1, archivedIds: ['int-after-err'] }))

    const client = createTestQueryClient()
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')

    const view = render(
      <QueryClientProvider client={client}>
        <CalendarArchiveSync />
      </QueryClientProvider>,
    )

    await flushMicrotasks()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INITIAL_DELAY_MS)
    })
    await flushMicrotasks()

    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)
    expect(invalidateSpy).not.toHaveBeenCalled()

    // Unmount cleans up listeners and cancels future interval/debounce runs.
    view.unmount()
    expect(mocks.unlistenCalls).toBe(1)
    expect(mocks.changeListeners.size).toBe(0)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INTERVAL_MS * 2)
    })
    expect(mocks.archiveCompletedCalendarEvents).toHaveBeenCalledTimes(1)
  })

  it('invalidates queries when retry-only pass recomputes relationships or when paused mid-pass after archiving', async () => {
    mocks.archiveCompletedCalendarEvents.mockImplementationOnce(async (opts?: {
      onEventArchived?: (id: string) => void
      onRelationshipsRecomputed?: (count: number) => void
    }) => {
      opts?.onRelationshipsRecomputed?.(2)
      return makeResult({ archived: 0 })
    })
    const client = createTestQueryClient()
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')

    const view = render(
      <QueryClientProvider client={client}>
        <CalendarArchiveSync />
      </QueryClientProvider>,
    )

    await flushMicrotasks()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_INITIAL_DELAY_MS)
    })
    await flushMicrotasks()

    expect(invalidateSpy).toHaveBeenCalled()
    invalidateSpy.mockClear()

    // Now test pausing archival mid-pass on the same brain after archiving an event.
    let resolvePass: ((value: ArchiveCompletedCalendarEventsResult) => void) | null = null
    mocks.archiveCompletedCalendarEvents.mockImplementationOnce((opts?: {
      onEventArchived?: (id: string) => void
    }) => {
      opts?.onEventArchived?.('int-mid-pass')
      return new Promise<ArchiveCompletedCalendarEventsResult>((resolve) => {
        resolvePass = resolve
      })
    })

    const emitChanged = (): void => {
      for (const listener of mocks.changeListeners) listener()
    }
    act(() => emitChanged())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CALENDAR_ARCHIVE_CHANGE_DEBOUNCE_MS)
    })
    await flushMicrotasks()

    // Disable archival while pass is in flight on the same brain.
    mocks.settings = { ...mocks.settings, archivePastEvents: false }
    client.setQueryData(queryKeys.calendarSettings(), mocks.settings)
    await flushMicrotasks()

    await act(async () => {
      resolvePass?.(makeResult({ archived: 1, archivedIds: ['int-mid-pass'] }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(invalidateSpy).toHaveBeenCalled()
    view.unmount()
  })
})
