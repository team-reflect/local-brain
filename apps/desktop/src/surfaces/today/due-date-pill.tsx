import type { ReactNode } from 'react'
import type { DueDateTone } from '../../lib/task-utils'
import { cn } from '../../lib/utils'

/** Compact semantic due-date pill used on Today action-rail task rows. */
export function DueDatePill({ label, tone }: { label: string; tone: DueDateTone }): ReactNode {
  const toneClass =
    tone === 'danger'
      ? 'bg-destructive/12 text-destructive'
      : tone === 'warning'
        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
        : tone === 'soon'
          ? 'bg-secondary text-foreground'
          : 'text-muted-foreground'
  return (
    <span
      className={cn(
        'tabular-nums shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none whitespace-nowrap',
        toneClass,
      )}
    >
      {label}
    </span>
  )
}
