import type { ReactNode } from 'react'
import type { DueDateTone } from '../../lib/task-utils'
import { cn } from '../../lib/utils'

/** Compact semantic due-date pill used on Today action-rail task rows. */
export function DueDatePill({ label, tone }: { label: string; tone: DueDateTone }): ReactNode {
  const toneClass =
    tone === 'danger'
      ? 'border-destructive/25 bg-destructive/12 text-destructive dark:border-destructive/30 dark:bg-destructive/15'
      : tone === 'warning'
        ? 'border-amber-500/30 bg-amber-500/15 text-amber-700 dark:border-amber-400/25 dark:text-amber-300'
        : tone === 'soon'
          ? 'border-border/75 bg-secondary/75 text-foreground'
          : 'border-transparent text-muted-foreground'
  return (
    <span
      className={cn(
        'lb-tabular shrink-0 select-none rounded-full border px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none whitespace-nowrap',
        toneClass,
      )}
    >
      {label}
    </span>
  )
}
