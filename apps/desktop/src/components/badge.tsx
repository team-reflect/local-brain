import type { ReactNode } from 'react'
import { cn } from '../lib/utils'

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

const TONE: Record<BadgeTone, string> = {
  neutral: 'border-border/75 bg-secondary/75 text-secondary-foreground',
  accent: 'border-primary/25 bg-accent/75 text-accent-foreground dark:border-primary/30',
  success:
    'border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300',
  warning:
    'border-amber-500/30 bg-amber-500/15 text-amber-700 dark:border-amber-400/25 dark:bg-amber-500/15 dark:text-amber-300',
  danger:
    'border-destructive/25 bg-destructive/12 text-destructive dark:border-destructive/30 dark:bg-destructive/15',
}

/** A Cue-inspired tinted glass pill badge: small, full-radius, hairline-bordered. For status/kind/state. */
export function Badge({
  tone = 'neutral',
  className,
  children,
}: {
  tone?: BadgeTone
  className?: string
  children: ReactNode
}): ReactNode {
  return (
    <span
      className={cn(
        'inline-flex select-none items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight whitespace-nowrap',
        TONE[tone],
        className,
      )}
    >
      {children}
    </span>
  )
}

/** Semantic tone per record status, mapped once so screens never invent their own. */
const STATUS_TONE: Record<string, BadgeTone> = {
  open: 'neutral',
  active: 'accent',
  in_progress: 'accent',
  waiting: 'warning',
  blocked: 'warning',
  scheduled: 'accent',
  paused: 'neutral',
  done: 'success',
  completed: 'success',
  archived: 'neutral',
  cancelled: 'neutral',
}

function titleCase(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** A status pill that derives its tone from a known status string. */
export function StatusBadge({ status }: { status: string }): ReactNode {
  const tone = STATUS_TONE[status.toLowerCase()] ?? 'neutral'
  return <Badge tone={tone}>{titleCase(status)}</Badge>
}
