import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { Calendar, Check, ExternalLink } from 'lucide-react'
import {
  ONBOARDING_SOURCES,
  type CalendarAuthorizationStatus,
  type OnboardingCadence,
  type OnboardingLookback,
  type OnboardingSourceId,
} from '@local-brain/core'
import { nextOptionIndex } from '../../lib/onboarding'
import {
  useCalendarAuthorization,
  useCalendars,
  useCalendarSettings,
  useConnectCalendar,
  useOpenCalendarSystemSettings,
} from '../../lib/queries'
import { sectionLabel } from '../../lib/ui'
import { cn, errorMessage } from '../../lib/utils'
import { Alert } from '../alert'
import { Badge, type BadgeTone } from '../badge'
import { Button } from '../button'

export interface StepSourcesProps {
  selectedSources: readonly OnboardingSourceId[]
  lookback: OnboardingLookback
  cadence: OnboardingCadence
  onToggleSource: (sourceId: OnboardingSourceId) => void
  onLookbackChange: (lookback: OnboardingLookback) => void
  onCadenceChange: (cadence: OnboardingCadence) => void
}

const LOOKBACK_OPTIONS: ReadonlyArray<{ id: OnboardingLookback; label: string }> = [
  { id: '30d', label: '30d' },
  { id: '90d', label: '90d' },
  { id: '1y', label: '1 year' },
]

const CADENCE_OPTIONS: ReadonlyArray<{ id: OnboardingCadence; label: string }> = [
  { id: 'daily', label: 'Daily auto' },
  { id: 'manual', label: 'Manual' },
]

function isCalendarBlocked(status: CalendarAuthorizationStatus | undefined): boolean {
  return status === 'denied' || status === 'restricted' || status === 'writeOnly'
}

function calendarBadge(
  status: CalendarAuthorizationStatus | undefined,
  connected: boolean,
  calendarCount: number,
): { label: string; tone: BadgeTone } {
  if (status === 'unsupported') return { label: 'macOS only', tone: 'neutral' }
  if (isCalendarBlocked(status)) return { label: 'Access denied', tone: 'warning' }
  if (connected) {
    const suffix =
      calendarCount > 0 ? ` · ${calendarCount} ${calendarCount === 1 ? 'calendar' : 'calendars'}` : ''
    return { label: `Connected${suffix}`, tone: 'success' }
  }
  return { label: 'Not connected', tone: 'neutral' }
}

/**
 * Onboarding Step 3: connect native Apple Calendar (macOS EventKit) and choose
 * which agent-synced sources, backfill lookback window, and sync cadence to
 * include in the tailored prompt on Step 4.
 */
export function StepSources({
  selectedSources,
  lookback,
  cadence,
  onToggleSource,
  onLookbackChange,
  onCadenceChange,
}: StepSourcesProps): ReactNode {
  const authQuery = useCalendarAuthorization()
  const settingsQuery = useCalendarSettings()
  const connectCalendar = useConnectCalendar()
  const openSystemSettings = useOpenCalendarSystemSettings()
  const lookbackRefs = useRef<Array<HTMLButtonElement | null>>([])
  const cadenceRefs = useRef<Array<HTMLButtonElement | null>>([])

  function handleLookbackKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const nextIdx = nextOptionIndex(index, LOOKBACK_OPTIONS.length, event.key)
    if (nextIdx === null) return
    event.preventDefault()
    const next = LOOKBACK_OPTIONS[nextIdx]
    if (!next) return
    onLookbackChange(next.id)
    lookbackRefs.current[nextIdx]?.focus()
  }

  function handleCadenceKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const nextIdx = nextOptionIndex(index, CADENCE_OPTIONS.length, event.key)
    if (nextIdx === null) return
    event.preventDefault()
    const next = CADENCE_OPTIONS[nextIdx]
    if (!next) return
    onCadenceChange(next.id)
    cadenceRefs.current[nextIdx]?.focus()
  }

  const status = authQuery.data
  const enabled = settingsQuery.data?.enabled ?? false
  const isConnected = status === 'fullAccess' && enabled
  const blocked = isCalendarBlocked(status)
  const unsupported = status === 'unsupported'
  const calendarsQuery = useCalendars(isConnected)

  const badge = calendarBadge(status, isConnected, calendarsQuery.data?.length ?? 0)
  const selectedSet = new Set(selectedSources)
  const calendarError = connectCalendar.error ?? openSystemSettings.error

  return (
    <div className="space-y-3.5">
      <div>
        <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-foreground">
          Choose what to sync
        </h3>
        <p className="mt-0.5 text-xs text-pretty text-muted-foreground">
          Connect Apple Calendar natively, then pick the sources your agent will backfill on the
          next step.
        </p>
      </div>

      {/* Native Built-in: Apple Calendar */}
      <div className="space-y-2 rounded-lg border border-border bg-background/70 px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-primary">
              <Calendar className="size-3.5" aria-hidden />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-foreground">Apple Calendar</span>
                <Badge tone={badge.tone} className="font-mono text-[10px]">
                  {badge.label}
                </Badge>
              </div>
              <p className="truncate text-[11px] text-muted-foreground">
                Live read-only macOS EventKit for Google, iCloud & Exchange.
              </p>
            </div>
          </div>

          {unsupported ? null : blocked ? (
            <Button
              variant="outline"
              size="sm"
              disabled={openSystemSettings.isPending}
              onClick={() => openSystemSettings.mutate()}
              className="shrink-0"
            >
              <ExternalLink className="size-3" aria-hidden />
              <span>Open System Settings</span>
            </Button>
          ) : isConnected ? (
            <Button variant="outline" size="sm" disabled className="shrink-0">
              <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
              <span>Connected</span>
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              disabled={connectCalendar.isPending || authQuery.isPending}
              onClick={() => connectCalendar.mutate()}
              className="shrink-0"
            >
              {connectCalendar.isPending ? 'Connecting…' : 'Connect'}
            </Button>
          )}
        </div>

        {calendarError ? <Alert variant="error">{errorMessage(calendarError)}</Alert> : null}
      </div>

      {/* Agent-Synced Sources: Compact 2-Column Selectable Grid */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">Agent-synced sources</span>
          <span className="text-[11px] text-muted-foreground">
            Uses your agent&apos;s existing connectors
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {ONBOARDING_SOURCES.map((source) => {
            const active = selectedSet.has(source.id)
            return (
              <button
                key={source.id}
                type="button"
                aria-pressed={active}
                onClick={() => onToggleSource(source.id)}
                className={cn(
                  'flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors',
                  active
                    ? 'border-primary bg-accent/70 text-accent-foreground'
                    : 'border-border bg-background/70 text-foreground hover:bg-secondary/60',
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
                    active
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-card text-transparent',
                  )}
                >
                  <Check className="size-3" strokeWidth={2.5} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium">{source.label}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {source.description}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Compact Always-Side-By-Side Scope Row */}
      <div className="grid grid-cols-2 gap-3 pt-0.5">
        <div className="space-y-1">
          <span className={sectionLabel}>Initial backfill</span>
          <div
            role="radiogroup"
            aria-label="Initial backfill"
            className="lb-segmented-track grid w-full grid-cols-3 text-[11px]"
          >
            {LOOKBACK_OPTIONS.map((option, index) => {
              const active = option.id === lookback
              return (
                <button
                  key={option.id}
                  ref={(el) => {
                    lookbackRefs.current[index] = el
                  }}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  onClick={() => onLookbackChange(option.id)}
                  onKeyDown={(event) => handleLookbackKeyDown(event, index)}
                  className={cn(
                    'lb-segmented-item py-1 text-center text-[11px]',
                    active && 'lb-segmented-item-active font-medium',
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="space-y-1">
          <span className={sectionLabel}>Ongoing sync</span>
          <div
            role="radiogroup"
            aria-label="Ongoing sync"
            className="lb-segmented-track grid w-full grid-cols-2 text-[11px]"
          >
            {CADENCE_OPTIONS.map((option, index) => {
              const active = option.id === cadence
              return (
                <button
                  key={option.id}
                  ref={(el) => {
                    cadenceRefs.current[index] = el
                  }}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  onClick={() => onCadenceChange(option.id)}
                  onKeyDown={(event) => handleCadenceKeyDown(event, index)}
                  className={cn(
                    'lb-segmented-item py-1 text-center text-[11px]',
                    active && 'lb-segmented-item-active font-medium',
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
