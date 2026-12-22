import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { localDateString } from '@local-brain/core'
import { formatClockTime } from './upcoming-schedule-helpers'

/** Call `onTick` on each local minute boundary until the returned cleanup runs. */
function subscribeToMinutes(onTick: () => void): () => void {
  let timeoutId: ReturnType<typeof setTimeout>
  const scheduleNextTick = (): void => {
    const delayMs = Math.max(1000, 60_000 - (Date.now() % 60_000))
    timeoutId = setTimeout(() => {
      onTick()
      scheduleNextTick()
    }, delayMs)
  }
  scheduleNextTick()
  return () => clearTimeout(timeoutId)
}

function currentLocalDate(): string {
  return localDateString()
}

/** Today's local `YYYY-MM-DD`; re-renders the caller only when the date changes. */
export function useToday(): string {
  return useSyncExternalStore(subscribeToMinutes, currentLocalDate)
}

/**
 * Live timestamp (ms since epoch) that refreshes on each local minute boundary
 * so the schedule's current-time indicator stays accurate without polling.
 */
export function useCurrentTimeMs(): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  useEffect(() => subscribeToMinutes(() => setNowMs(Date.now())), [])

  return nowMs
}

/**
 * Horizontal current-time indicator rule aligned to the schedule row time
 * column, marking the current moment inside Today's event list.
 */
export function CurrentTimeIndicator({ nowMs }: { nowMs: number }): ReactNode {
  const timeLabel = formatClockTime(nowMs)
  return (
    <li
      role="separator"
      aria-label={`Current time, ${timeLabel}`}
      data-testid="current-time-indicator"
      className="flex select-none items-center gap-2 py-2"
    >
      <span className="lb-tabular w-[64px] shrink-0 text-right text-[11px] whitespace-nowrap font-semibold leading-none text-primary">
        {timeLabel}
      </span>
      <div aria-hidden className="flex min-w-0 flex-1 items-center">
        <span className="size-2 shrink-0 rounded-full bg-primary ring-2 ring-primary/20" />
        <span className="h-[1.5px] flex-1 rounded-full bg-primary/65" />
      </div>
    </li>
  )
}
