import { useMemo, type ReactNode } from 'react'
import { RefreshCw } from 'lucide-react'
import { defaultSelectedCalendarIds, type CalendarInfo } from '@local-brain/core'
import { Badge } from '../../components/badge'
import { Button } from '../../components/button'
import { QueryError } from '../../components/query-error'
import { Checkbox } from '../../components/ui/checkbox'
import type { useCalendars } from '../../lib/queries'
import { sectionLabel } from '../../lib/ui'
import { cn } from '../../lib/utils'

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

function calendarPillLabel(calendar: CalendarInfo): string | null {
  if (calendar.isSubscribed || calendar.calendarType === 'subscription') return 'Subscribed'
  if (!calendar.allowsContentModifications) return 'Read-only'
  return null
}

/** Choose which connected calendars appear on Today, grouped by account. */
export function CalendarPicker({
  query,
  savedSelectedIds,
  disabled,
  onRefresh,
  onSelectionChange,
}: {
  query: ReturnType<typeof useCalendars>
  /** The saved selection, or nothing before the first choice, when core's defaults apply. */
  savedSelectedIds: string[] | null | undefined
  disabled: boolean
  onRefresh: () => void
  onSelectionChange: (selectedCalendarIds: string[]) => void
}): ReactNode {
  const calendars = useMemo(() => query.data ?? [], [query.data])
  const groups = useMemo(() => groupCalendarsBySource(calendars), [calendars])

  const effectiveSelectedIds = useMemo(() => {
    if (savedSelectedIds !== undefined && savedSelectedIds !== null) return savedSelectedIds
    return defaultSelectedCalendarIds(calendars)
  }, [calendars, savedSelectedIds])

  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds])
  const selectedCount = useMemo(
    () => calendars.filter((calendar) => selectedSet.has(calendar.id)).length,
    [calendars, selectedSet],
  )

  function toggleCalendar(calendarId: string, checked: boolean): void {
    const nextIds = checked
      ? [...new Set([...effectiveSelectedIds, calendarId])]
      : effectiveSelectedIds.filter((id) => id !== calendarId)
    onSelectionChange(nextIds)
  }

  return (
    <div className="px-4 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground">Calendars</span>
          {!query.isPending ? (
            <span className="lb-tabular font-mono text-[11px] text-muted-foreground">
              {selectedCount} of {calendars.length}{' '}
              {calendars.length === 1 ? 'calendar' : 'calendars'}
            </span>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={query.isFetching}
          onClick={onRefresh}
        >
          <RefreshCw
            aria-hidden
            className={cn('size-3.5', query.isFetching && 'animate-spin')}
          />
          <span>Refresh</span>
        </Button>
      </div>

      {query.isError && !query.data ? (
        <div className="mt-3">
          <QueryError
            title="Could not load calendars"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        </div>
      ) : query.isPending ? (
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
                          disabled={disabled}
                          onCheckedChange={(next) =>
                            toggleCalendar(calendar.id, next === true)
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
  )
}
