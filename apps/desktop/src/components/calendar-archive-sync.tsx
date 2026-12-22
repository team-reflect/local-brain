import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  createCalendarArchiveSyncController,
  type CalendarArchiveSyncController,
} from '../lib/calendar-archive-sync-controller'
import { isCalendarConnected } from '../lib/calendar-access'
import { useCalendarAuthorization, useCalendarSettings } from '../lib/queries'

/**
 * Headless coordinator that selectively archives completed macOS Apple Calendar
 * events into SQLite when live Calendar integration and past-event archival are
 * enabled. Mounted once per active brain workspace; renders nothing.
 */
export function CalendarArchiveSync(): null {
  const calendarAuth = useCalendarAuthorization()
  const calendarSettings = useCalendarSettings()
  const queryClient = useQueryClient()
  const controllerRef = useRef<CalendarArchiveSyncController | null>(null)

  const shouldArchive =
    isCalendarConnected(calendarAuth.data, calendarSettings.data) &&
    calendarSettings.data?.archivePastEvents !== false

  useEffect(() => {
    const controller = createCalendarArchiveSyncController(queryClient)
    controllerRef.current = controller
    return () => {
      controller.dispose()
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
    }
  }, [queryClient])

  useEffect(() => {
    controllerRef.current?.setActive(shouldArchive)
  }, [shouldArchive])

  return null
}
