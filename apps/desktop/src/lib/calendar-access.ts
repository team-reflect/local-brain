import type { CalendarAuthorizationStatus, CalendarSettings } from '@local-brain/core'

/** Whether macOS refuses the read access Local Brain needs, so only System Settings can restore it. */
export function isCalendarAccessBlocked(
  status: CalendarAuthorizationStatus | null | undefined,
): boolean {
  return status === 'denied' || status === 'restricted' || status === 'writeOnly'
}

/** Whether live Apple Calendar is both permitted by macOS and turned on for this brain. */
export function isCalendarConnected(
  status: CalendarAuthorizationStatus | null | undefined,
  settings: Pick<CalendarSettings, 'enabled'> | null | undefined,
): boolean {
  return status === 'fullAccess' && settings?.enabled === true
}
