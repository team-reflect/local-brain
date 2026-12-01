import { useEffect, useMemo, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ExternalLink, RefreshCw } from 'lucide-react'
import {
  defaultSelectedCalendarIds,
  type CalendarAuthorizationStatus,
  type CalendarInfo,
} from '@local-brain/core'
import { Alert } from '../../components/alert'
import { Badge, type BadgeTone } from '../../components/badge'
import { Button } from '../../components/button'
import { QueryError } from '../../components/query-error'
import { SettingsSection } from '../../components/settings/section'
import { Checkbox } from '../../components/ui/checkbox'
import {
  CALENDAR_AUTH_KEY,
  CALENDAR_LIVE_EVENTS_PREFIX,
  CALENDARS_KEY,
  useCalendarAuthorization,
  useCalendarChangeSubscription,
  useCalendars,
  useCalendarSettings,
  useConnectCalendar,
  useOpenCalendarSystemSettings,
  useSetCalendarSettings,
} from '../../lib/queries'
import { sectionLabel } from '../../lib/ui'
import { cn, errorMessage } from '../../lib/utils'

export interface CalendarSourceGroup {
  source: string
  calendars: CalendarInfo[]
}

/** Group native macOS calendars by account/source name with stable, readable ordering. */
export function groupCalendarsBySource(calendars: readonly CalendarInfo[]): CalendarSourceGroup[] {
  const bySource = new Map<string, CalendarInfo[]>()

  for (const calendar of calendars) {
    const source = calendar.source.trim() || 'Other'
    const bucket = bySource.get(source) ?? []
    bucket.push(calendar)
    bySource.set(source, bucket)
  }

  return [...bySource.entries()]
    .sort(([a], [b]) => {
      if (a === 'Other' && b !== 'Other') return 1
      if (b === 'Other' && a !== 'Other') return -1
      return a.localeCompare(b, undefined, { sensitivity: 'base' })
    })
    .map(([source, items]) => ({
      source,
      calendars: [...items].sort((a, b) => {
        const aWritable = a.allowsContentModifications && !a.isSubscribed ? 0 : 1
        const bWritable = b.allowsContentModifications && !b.isSubscribed ? 0 : 1
        if (aWritable !== bWritable) return aWritable - bWritable
        return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
      }),
    }))
}

function isAccessBlocked(status: CalendarAuthorizationStatus | undefined): boolean {
  return status === 'denied' || status === 'restricted' || status === 'writeOnly'
}

function statusBadgeForCalendar(
  status: CalendarAuthorizationStatus | undefined,
  enabled: boolean,
): { label: string; tone: BadgeTone } | null {
  if (status === undefined) return null
  if (status === 'unsupported') return { label: 'Unavailable', tone: 'neutral' }
  if (isAccessBlocked(status)) return { label: 'Access denied', tone: 'warning' }
  if (status === 'fullAccess' && enabled) return { label: 'Connected', tone: 'success' }
  return { label: 'Not connected', tone: 'neutral' }
}

function calendarPillLabel(calendar: CalendarInfo): string | null {
  if (calendar.isSubscribed || calendar.calendarType === 'subscription') return 'Subscribed'
  if (!calendar.allowsContentModifications) return 'Read-only'
  return null
}

/**
 * Settings → Calendar section for live read-only macOS Apple Calendar access.
 * Connects via EventKit, lets the user pick which calendars appear on Today,
 * and groups calendars by account with their native colors.
 */
export function CalendarSettings(): ReactNode {
  const queryClient = useQueryClient()
  const authQuery = useCalendarAuthorization()
  const settingsQuery = useCalendarSettings()
  const connectCalendar = useConnectCalendar()
  const setCalendarSettings = useSetCalendarSettings()
  const openSystemSettings = useOpenCalendarSystemSettings()

  const status = authQuery.data
  const enabled = settingsQuery.data?.enabled ?? false
  const isConnected = status === 'fullAccess' && enabled
  const blocked = isAccessBlocked(status)

  const calendarsQuery = useCalendars(isConnected)
  useCalendarChangeSubscription(isConnected)

  // Re-check EventKit authorization when returning from macOS System Settings.
  useEffect(() => {
    if (!blocked && status !== 'notDetermined') return
    if (typeof window === 'undefined') return
    const handleFocus = (): void => {
      void queryClient.invalidateQueries({ queryKey: CALENDAR_AUTH_KEY })
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [blocked, queryClient, status])

  const calendars = useMemo(() => calendarsQuery.data ?? [], [calendarsQuery.data])
  const groups = useMemo(() => groupCalendarsBySource(calendars), [calendars])

  const effectiveSelectedIds = useMemo(() => {
    const saved = settingsQuery.data?.selectedCalendarIds
    if (saved !== undefined && saved !== null) return saved
    return defaultSelectedCalendarIds(calendars)
  }, [calendars, settingsQuery.data?.selectedCalendarIds])

  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds])
  const selectedCount = useMemo(
    () => calendars.filter((calendar) => selectedSet.has(calendar.id)).length,
    [calendars, selectedSet],
  )

  const badge = statusBadgeForCalendar(status, enabled)
  const busy = connectCalendar.isPending || setCalendarSettings.isPending
  const actionError = connectCalendar.error ?? setCalendarSettings.error ?? openSystemSettings.error

  function handleToggleEnabled(nextChecked: boolean): void {
    if (nextChecked) {
      connectCalendar.mutate()
      return
    }
    setCalendarSettings.mutate({ enabled: false })
  }

  function handleToggleCalendar(calendarId: string, checked: boolean): void {
    const nextIds = checked
      ? [...new Set([...effectiveSelectedIds, calendarId])]
      : effectiveSelectedIds.filter((id) => id !== calendarId)
    setCalendarSettings.mutate({ enabled: true, selectedCalendarIds: nextIds })
  }

  function handleRefresh(): void {
    void queryClient.invalidateQueries({ queryKey: CALENDAR_AUTH_KEY })
    void queryClient.invalidateQueries({ queryKey: CALENDARS_KEY })
    void queryClient.invalidateQueries({ queryKey: CALENDAR_LIVE_EVENTS_PREFIX })
  }

  return (
    <SettingsSection id="calendar">
      <div className="px-4 py-3.5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-sm font-medium text-foreground">Apple Calendar</div>
              {badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null}
            </div>
            <p className="mt-0.5 text-xs text-pretty text-muted-foreground">
              Show live upcoming events from macOS Calendar across your connected Google, iCloud,
              and Exchange accounts. Read-only and never synced to SQLite.
            </p>
          </div>

          {status !== undefined && status !== 'unsupported' ? (
            <button
              type="button"
              role="switch"
              aria-checked={isConnected}
              aria-label="Enable Apple Calendar"
              disabled={busy || blocked}
              onClick={() => handleToggleEnabled(!isConnected)}
              className={cn(
                'relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-default select-none items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50',
                isConnected
                  ? 'border-primary bg-primary'
                  : 'border-border bg-secondary',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform',
                  isConnected ? 'translate-x-4' : 'translate-x-0.5',
                )}
              />
            </button>
          ) : null}
        </div>

        {status === 'unsupported' ? (
          <p className="mt-3 text-xs text-muted-foreground">
            Apple Calendar is only available on macOS.
          </p>
        ) : null}

        {status === 'notDetermined' || (status === 'fullAccess' && !enabled) ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => handleToggleEnabled(true)}
            >
              {connectCalendar.isPending ? 'Connecting…' : 'Connect Apple Calendar'}
            </Button>
          </div>
        ) : null}

        {blocked ? (
          <div className="mt-3 flex flex-col gap-2.5">
            <Alert variant="warning">
              {status === 'writeOnly'
                ? 'Local Brain has write-only Calendar permission. Grant Full Access in System Settings → Privacy & Security → Calendars to read upcoming events.'
                : 'Calendar access is restricted or denied. Grant Full Access to Local Brain in System Settings → Privacy & Security → Calendars.'}
            </Alert>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={openSystemSettings.isPending}
                onClick={() => openSystemSettings.mutate()}
              >
                <ExternalLink aria-hidden className="size-3.5" />
                <span>Open System Settings</span>
              </Button>
              <Button variant="ghost" size="sm" onClick={handleRefresh}>
                <RefreshCw aria-hidden className="size-3.5" />
                <span>Re-check</span>
              </Button>
            </div>
          </div>
        ) : null}

        {authQuery.isError && status === undefined ? (
          <div className="mt-3">
            <QueryError
              title="Could not check Apple Calendar access"
              error={authQuery.error}
              onRetry={() => void authQuery.refetch()}
            />
          </div>
        ) : null}

        {status === 'fullAccess' && settingsQuery.isError && !settingsQuery.data ? (
          <div className="mt-3">
            <QueryError
              title="Could not load calendar settings"
              error={settingsQuery.error}
              onRetry={() => void settingsQuery.refetch()}
            />
          </div>
        ) : null}

        {actionError ? (
          <Alert variant="error" className="mt-3">
            {errorMessage(actionError)}
          </Alert>
        ) : null}
      </div>

      {isConnected ? (
        <div className="px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-foreground">Calendars</span>
              {!calendarsQuery.isPending ? (
                <span className="lb-tabular font-mono text-[11px] text-muted-foreground">
                  {selectedCount} of {calendars.length}{' '}
                  {calendars.length === 1 ? 'calendar' : 'calendars'}
                </span>
              ) : null}
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={calendarsQuery.isFetching}
              onClick={handleRefresh}
            >
              <RefreshCw
                aria-hidden
                className={cn('size-3.5', calendarsQuery.isFetching && 'animate-spin')}
              />
              <span>Refresh</span>
            </Button>
          </div>

          {calendarsQuery.isError && !calendarsQuery.data ? (
            <div className="mt-3">
              <QueryError
                title="Could not load calendars"
                error={calendarsQuery.error}
                onRetry={() => void calendarsQuery.refetch()}
              />
            </div>
          ) : calendarsQuery.isPending ? (
            <p className="mt-3 text-xs text-muted-foreground">Loading calendars…</p>
          ) : groups.length === 0 ? (
            <p className="mt-3 text-xs text-pretty text-muted-foreground">
              No calendars found. Add your Google, iCloud, or Exchange accounts in System Settings →
              Internet Accounts.
            </p>
          ) : (
            <div className="mt-3 flex flex-col gap-4">
              {groups.map((group) => (
                <div key={group.source}>
                  <p className={cn(sectionLabel, 'mb-1.5 px-1')}>{group.source}</p>
                  <ul
                    aria-label={group.source}
                    className="divide-y divide-border/70 rounded-lg border border-border bg-background/50"
                  >
                    {group.calendars.map((calendar) => {
                      const checked = selectedSet.has(calendar.id)
                      const pill = calendarPillLabel(calendar)
                      return (
                        <li key={calendar.id}>
                          <label className="flex cursor-default select-none items-center gap-2.5 px-3 py-2 text-sm text-foreground transition-colors hover:bg-secondary/50">
                            <Checkbox
                              checked={checked}
                              disabled={busy}
                              onCheckedChange={(next) =>
                                handleToggleCalendar(calendar.id, next === true)
                              }
                              aria-label={calendar.title}
                            />
                            <span
                              aria-hidden
                              className="size-2.5 shrink-0 rounded-full bg-muted-foreground/50 ring-1 ring-black/10 dark:ring-white/15"
                              style={
                                calendar.color
                                  ? { backgroundColor: calendar.color }
                                  : undefined
                              }
                            />
                            <span className="min-w-0 flex-1 truncate">{calendar.title}</span>
                            {pill ? <Badge tone="neutral">{pill}</Badge> : null}
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </SettingsSection>
  )
}
