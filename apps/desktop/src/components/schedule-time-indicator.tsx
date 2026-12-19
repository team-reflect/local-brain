import { useEffect, useState, type ReactNode } from 'react'
import { formatClockTime } from './upcoming-schedule-helpers'

/**
 * Live timestamp (ms since epoch) that refreshes on each local minute boundary
 * so the schedule's current-time indicator stays accurate without polling.
 */
export function useCurrentTimeMs(): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const scheduleNextTick = (): void => {
      const current = Date.now()
      const delayMs = Math.max(1000, 60_000 - (current % 60_000))
      timeoutId = setTimeout(() => {
        setNowMs(Date.now())
        scheduleNextTick()
      }, delayMs)
    }
    scheduleNextTick()
    return () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    }
  }, [])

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
      className="flex select-none items-center gap-2.5 py-1"
    >
      <span className="lb-tabular w-[60px] shrink-0 text-right font-mono text-[10.5px] font-semibold leading-none text-primary">
        {timeLabel}
      </span>
      <div aria-hidden className="flex min-w-0 flex-1 items-center">
        <span className="size-2 shrink-0 rounded-full bg-primary ring-2 ring-primary/20" />
        <span className="h-[1.5px] flex-1 rounded-full bg-primary/65" />
      </div>
    </li>
  )
}
