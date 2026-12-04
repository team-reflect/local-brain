import { z } from 'zod'
import type { DatabaseIdentity } from '../../db/identity'
import type { CalendarInfo } from '../../ipc/calendar'
import { getSettingRaw } from './getters'
import { setSetting } from './setters'

/**
 * Persisted live Apple Calendar preferences stored in the `settings` table
 * under `'calendar.v1'`. Shared between the desktop app and the `brain` CLI so
 * both surfaces read the exact same enabled state and calendar selection.
 */

export const CALENDAR_SETTINGS_KEY = 'calendar.v1'

export interface CalendarSettings {
  /** Whether live macOS EventKit calendar integration is turned on. */
  enabled: boolean
  /**
   * Chosen native calendar IDs, or `null` when the user has not initialized
   * a selection yet (`[]` means explicitly zero calendars selected).
   */
  selectedCalendarIds: string[] | null
  /**
   * Whether completed events from selected calendars are selectively archived
   * into SQLite `interactions` for timelines, search, and Chat.
   */
  archivePastEvents: boolean
}

function defaultCalendarSettings(): CalendarSettings {
  return { enabled: false, selectedCalendarIds: null, archivePastEvents: true }
}

/** Default calendar settings when no persisted value exists or stored JSON is invalid. */
export const DEFAULT_CALENDAR_SETTINGS: Readonly<CalendarSettings> = defaultCalendarSettings()

function normalizeCalendarIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of ids) {
    const trimmed = raw.trim()
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed)
      normalized.push(trimmed)
    }
  }
  return normalized
}

const selectedCalendarIdsSchema = z
  .union([z.array(z.string()).transform(normalizeCalendarIds), z.null()])
  .catch(null)

/** Zod schema for `settings['calendar.v1']`, degrading invalid stored shapes safely. */
export const calendarSettingsSchema = z
  .object({
    enabled: z.boolean().catch(false),
    selectedCalendarIds: selectedCalendarIdsSchema.default(null),
    archivePastEvents: z.boolean().catch(true).default(true),
  })
  .catch(defaultCalendarSettings)

/** Load persisted calendar settings from SQLite, falling back safely if absent or corrupt. */
export async function getCalendarSettings(
  identity?: DatabaseIdentity,
): Promise<CalendarSettings> {
  const raw = await getSettingRaw(CALENDAR_SETTINGS_KEY, identity)
  return calendarSettingsSchema.parse(raw)
}

let calendarSettingsUpdateQueue: Promise<void> = Promise.resolve()

/**
 * Merge a partial update into persisted calendar settings and return the saved
 * normalized settings. Concurrent patches are serialized so rapid toggles never
 * drop an update.
 */
export function setCalendarSettings(
  patch: Partial<CalendarSettings>,
  identity?: DatabaseIdentity,
): Promise<CalendarSettings> {
  const run = calendarSettingsUpdateQueue
    .catch(() => undefined)
    .then(async () => {
      const current = await getCalendarSettings(identity)
      const next = calendarSettingsSchema.parse({
        enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
        selectedCalendarIds:
          patch.selectedCalendarIds !== undefined
            ? patch.selectedCalendarIds
            : current.selectedCalendarIds,
        archivePastEvents:
          patch.archivePastEvents !== undefined
            ? patch.archivePastEvents
            : current.archivePastEvents,
      })
      await setSetting(CALENDAR_SETTINGS_KEY, next, identity)
      return next
    })

  calendarSettingsUpdateQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * Choose smart default calendar IDs on first connection: writable, non-subscribed
 * personal/work calendars, excluding birthdays, subscriptions, and read-only shared
 * calendars. Returns `[]` if no calendars match so the user explicitly picks.
 */
export function defaultSelectedCalendarIds(calendars: readonly CalendarInfo[]): string[] {
  const seen = new Set<string>()
  const selected: string[] = []
  for (const calendar of calendars) {
    if (
      !calendar.allowsContentModifications ||
      calendar.isSubscribed ||
      calendar.calendarType === 'birthday' ||
      calendar.calendarType === 'subscription'
    ) {
      continue
    }
    const id = calendar.id.trim()
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id)
      selected.push(id)
    }
  }
  return selected
}
