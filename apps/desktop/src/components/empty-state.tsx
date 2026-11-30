import type { ReactNode } from 'react'
import { cn } from '../lib/utils'

type EmptyStateVariant = 'panel' | 'plain'

/** Calm, text-forward empty state for lists and panes, with an optional frosted glass icon medallion. */
export function EmptyState({
  title,
  hint,
  action,
  icon,
  className,
  variant = 'panel',
}: {
  title: string
  hint?: ReactNode
  action?: ReactNode
  icon?: ReactNode
  className?: string
  variant?: EmptyStateVariant
}): ReactNode {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-1.5 px-6 py-10 text-center',
        variant === 'panel' && 'lb-empty-panel rounded-xl border border-dashed border-border/80',
        className,
      )}
    >
      {icon ? (
        <div
          aria-hidden
          className="lb-empty-medallion mb-1.5 flex size-10 items-center justify-center rounded-xl border border-border/80 text-muted-foreground"
        >
          {icon}
        </div>
      ) : null}
      <p className="max-w-prose text-sm font-medium tracking-[-0.01em] text-balance text-foreground">
        {title}
      </p>
      {hint ? (
        <p className="max-w-prose text-xs leading-relaxed text-pretty text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  )
}
