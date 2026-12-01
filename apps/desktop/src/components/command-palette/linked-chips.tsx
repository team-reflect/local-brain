import type { ReactNode } from 'react'

/** Compact non-interactive chip list for linked entities in Spotlight previews. */
export function LinkedChips({ labels }: { labels: readonly string[] }): ReactNode {
  if (labels.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5 pt-1">
      {labels.map((label, index) => (
        <span
          key={`${label}:${index}`}
          className="inline-flex max-w-full items-center rounded-md border border-border/70 bg-background/70 px-2 py-0.5 text-[11px] text-muted-foreground"
        >
          <span className="truncate">{label}</span>
        </span>
      ))}
    </div>
  )
}
