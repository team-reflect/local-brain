import type { ReactNode } from 'react'
import { normalizeStrengthLevel } from '../../lib/record-format'
import { cn } from '../../lib/utils'

/** Compact 5-dot visual relationship strength meter shared across Network, Preview & Person dossiers. */
export function StrengthMeter({
  strength,
  showLabel = false,
  className,
}: {
  strength: number | null | undefined
  showLabel?: boolean
  className?: string
}): ReactNode {
  const level = normalizeStrengthLevel(strength)
  if (level === 0) return null
  return (
    <span
      role="img"
      aria-label={`Relationship strength ${level} of 5`}
      title={`Strength ${level}/5`}
      className={cn('inline-flex items-center gap-1', className)}
    >
      <span className="inline-flex items-center gap-0.5">
        {[0, 1, 2, 3, 4].map((index) => (
          <span
            key={index}
            aria-hidden
            className={cn(
              'inline-block size-1.5 rounded-full transition-colors',
              index < level ? 'bg-primary' : 'bg-foreground/15',
            )}
          />
        ))}
      </span>
      {showLabel ? (
        <span className="tabular-nums font-mono text-[11px] text-muted-foreground">{level}/5</span>
      ) : null}
    </span>
  )
}
