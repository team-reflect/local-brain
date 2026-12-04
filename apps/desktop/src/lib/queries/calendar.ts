import { useEffect } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  activeDatabaseIdentity,
  archiveCompletedCalendarEvents,
  defaultSelectedCalendarIds,
  getCalendarAuthorizationStatus,
  getCalendarSettings,
  listLiveUpcomingEvents,
  listNativeCalendars,
  openCalendarSystemSettings,
  requestCalendarAccess,
  setCalendarSettings,
  subscribeCalendarChanged,
  type ArchiveCompletedCalendarEventsOptions,
  type ArchiveCompletedCalendarEventsResult,
  type CalendarAuthorizationStatus,
  type CalendarInfo,
  type CalendarSettings,
  type DatabaseIdentity,
  type LiveCalendarEvent,
} from '@local-brain/core'

import {
  invalidateCalendarArchiveQueries,
  runExclusiveCalendarArchive,
} from '../calendar-archive-sync-controller'
import { queryKeys } from './keys'

async function isSameActiveBrain(expected: DatabaseIdentity): Promise<boolean> {
  try {
    const current = await activeDatabaseIdentity()
    return (
      current.databasePath === expected.databasePath && current.generation === expected.generation
    )
  } catch {
    return false
  }
}

/**
 * TanStack Query hooks for live macOS EventKit calendar integration, persisted
 * calendar selection settings, and live `calendar:changed` invalidation.
 */

export const CALENDAR_QUERY_PREFIX = queryKeys.calendar()
export const CALENDAR_AUTH_KEY = queryKeys.calendarAuthorization()
export const CALENDAR_SETTINGS_KEY = queryKeys.calendarSettings()
export const CALENDARS_KEY = queryKeys.calendars()
export const CALENDAR_LIVE_EVENTS_PREFIX = queryKeys.calendarLiveEvents()

/** Query the current macOS EventKit calendar authorization status. */
export function useCalendarAuthorization() {
  return useQuery<CalendarAuthorizationStatus>({
    queryKey: CALENDAR_AUTH_KEY,
    queryFn: getCalendarAuthorizationStatus,
  })
}

/** Query persisted calendar integration settings (`settings['calendar.v1']`). */
export function useCalendarSettings() {
  return useQuery<CalendarSettings>({
    queryKey: CALENDAR_SETTINGS_KEY,
    queryFn: () => getCalendarSettings(),
  })
}

/** Query native macOS calendars when EventKit access is granted. */
export function useCalendars(enabled = true) {
  return useQuery<CalendarInfo[]>({
    queryKey: CALENDARS_KEY,
    queryFn: listNativeCalendars,
    enabled,
  })
}

/**
 * Query live upcoming EventKit events enriched with Local Brain person matches.
 * Disabled automatically when `enabled` is false or no calendar IDs are selected.
 */
export function useLiveUpcomingEvents(
  days: number,
  calendarIds: readonly string[],
  enabled = true,
) {
  return useQuery<LiveCalendarEvent[]>({
    queryKey: [...CALENDAR_LIVE_EVENTS_PREFIX, days, calendarIds] as const,
    queryFn: () => listLiveUpcomingEvents({ days, calendarIds }),
    enabled: enabled && calendarIds.length > 0,
  })
}

/** Optimistically update `settings['calendar.v1']` and refresh live schedule queries. */
export function useSetCalendarSettings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (patch: Partial<CalendarSettings>) => {
      const identity = await activeDatabaseIdentity()
      const settings = await setCalendarSettings(patch, identity)
      return { settings, identity }
    },
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: CALENDAR_SETTINGS_KEY })
      const identity = await activeDatabaseIdentity().catch(() => null)
      const previous = queryClient.getQueryData<CalendarSettings>(CALENDAR_SETTINGS_KEY)
      queryClient.setQueryData<CalendarSettings>(CALENDAR_SETTINGS_KEY, (current) => ({
        enabled: patch.enabled ?? current?.enabled ?? false,
        selectedCalendarIds:
          patch.selectedCalendarIds !== undefined
            ? patch.selectedCalendarIds
            : (current?.selectedCalendarIds ?? null),
        archivePastEvents: patch.archivePastEvents ?? current?.archivePastEvents ?? true,
      }))
      return { previous, identity }
    },
    onError: async (_error, _patch, context) => {
      if (context?.previous === undefined) return
      if (context.identity && !(await isSameActiveBrain(context.identity))) return
      queryClient.setQueryData(CALENDAR_SETTINGS_KEY, context.previous)
    },
    onSuccess: async ({ settings, identity }) => {
      if (!(await isSameActiveBrain(identity))) return
      queryClient.setQueryData(CALENDAR_SETTINGS_KEY, settings)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: CALENDAR_SETTINGS_KEY })
      void queryClient.invalidateQueries({ queryKey: CALENDAR_LIVE_EVENTS_PREFIX })
      void queryClient.invalidateQueries({ queryKey: queryKeys.brainHealth() })
    },
    meta: { affectsChunks: false },
  })
}

export interface ConnectCalendarResult {
  granted: boolean
  calendars: CalendarInfo[]
  settings: CalendarSettings | null
  identity: DatabaseIdentity
}

/**
 * Connect Apple Calendar: prompts EventKit permission if `notDetermined`,
 * discovers native calendars, seeds smart writable defaults when no selection
 * has been saved yet, and enables live calendar display.
 */
export function useConnectCalendar() {
  const queryClient = useQueryClient()
  return useMutation<ConnectCalendarResult>({
    mutationFn: async () => {
      const identity = await activeDatabaseIdentity()
      const currentStatus = await getCalendarAuthorizationStatus()
      let granted = currentStatus === 'fullAccess'

      if (currentStatus === 'notDetermined') {
        granted = await requestCalendarAccess()
      }

      if (!granted) {
        return { granted: false, calendars: [], settings: null, identity }
      }

      const [calendars, currentSettings] = await Promise.all([
        listNativeCalendars(),
        getCalendarSettings(),
      ])

      const patch: Partial<CalendarSettings> =
        currentSettings.selectedCalendarIds === null
          ? { enabled: true, selectedCalendarIds: defaultSelectedCalendarIds(calendars) }
          : { enabled: true }

      const settings = await setCalendarSettings(patch, identity)
      return { granted: true, calendars, settings, identity }
    },
    onSuccess: async (result) => {
      if (result.granted) {
        queryClient.setQueryData<CalendarAuthorizationStatus>(CALENDAR_AUTH_KEY, 'fullAccess')
        queryClient.setQueryData<CalendarInfo[]>(CALENDARS_KEY, result.calendars)
        if (result.settings && (await isSameActiveBrain(result.identity))) {
          queryClient.setQueryData<CalendarSettings>(CALENDAR_SETTINGS_KEY, result.settings)
        }
        void queryClient.invalidateQueries({ queryKey: CALENDAR_LIVE_EVENTS_PREFIX })
        void queryClient.invalidateQueries({ queryKey: queryKeys.brainHealth() })
      } else {
        void queryClient.invalidateQueries({ queryKey: CALENDAR_AUTH_KEY })
      }
    },
    meta: { affectsChunks: false },
  })
}

/** Open macOS System Settings directly to Privacy & Security → Calendars. */
export function useOpenCalendarSystemSettings() {
  return useMutation({
    mutationFn: openCalendarSystemSettings,
    meta: { affectsChunks: false },
  })
}

export type ArchiveCompletedCalendarEventsMutationOptions = Omit<
  ArchiveCompletedCalendarEventsOptions,
  'expectedIdentity'
>

/**
 * Manually trigger selective archival of recently completed Apple Calendar
 * events into SQLite, pinned to the active brain identity and serialized with
 * background archival passes.
 */
export function useArchiveCompletedCalendarEvents() {
  const queryClient = useQueryClient()
  return useMutation<
    ArchiveCompletedCalendarEventsResult,
    Error,
    ArchiveCompletedCalendarEventsMutationOptions | void
  >({
    mutationFn: async (options) => {
      const identity = await activeDatabaseIdentity()
      let needsRefresh = false
      try {
        const result = await runExclusiveCalendarArchive(() =>
          archiveCompletedCalendarEvents({
            ...(options ?? {}),
            expectedIdentity: identity,
            onEventArchived: (interactionId) => {
              needsRefresh = true
              options?.onEventArchived?.(interactionId)
            },
            onRelationshipsRecomputed: (count) => {
              if (count > 0) needsRefresh = true
              options?.onRelationshipsRecomputed?.(count)
            },
          }),
        )
        if (result.archived > 0) {
          needsRefresh = true
        }
        return result
      } finally {
        if (needsRefresh && (await isSameActiveBrain(identity))) {
          await invalidateCalendarArchiveQueries(queryClient)
        }
      }
    },
    meta: { affectsChunks: true },
  })
}

/**
 * Subscribe to native EventKit `calendar:changed` notifications while `enabled`
 * is true, invalidating calendar lists and live upcoming event queries so edits
 * in Apple/Google Calendar appear immediately.
 */
export function useCalendarChangeSubscription(enabled: boolean): void {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let unlisten: (() => void) | null = null

    void subscribeCalendarChanged(() => {
      void queryClient.invalidateQueries({ queryKey: CALENDARS_KEY })
      void queryClient.invalidateQueries({ queryKey: CALENDAR_LIVE_EVENTS_PREFIX })
    })
      .then((dispose) => {
        if (disposed) {
          dispose()
        } else {
          unlisten = dispose
        }
      })
      .catch(() => {
        // Subscription failures degrade cleanly to manual/focus refresh without unhandled rejections.
      })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [enabled, queryClient])
}
