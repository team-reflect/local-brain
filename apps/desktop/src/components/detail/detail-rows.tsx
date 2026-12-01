import type { ReactNode } from 'react'
import { metaText } from '../../lib/ui'
import { cn } from '../../lib/utils'
import { Section } from '../section'

export interface DetailRow {
  id: string
  title: ReactNode
  subtitle?: ReactNode
  meta?: ReactNode
  body?: ReactNode
}

/** Divided key-value / timeline row list shared across detail dossiers. */
export function DetailRows({ title, rows }: { title: string; rows: DetailRow[] }): ReactNode {
  const visible = rows.filter(
    (row) => row.title !== null && row.title !== undefined && row.title !== '',
  )
  if (visible.length === 0) return null
  return (
    <Section title={title}>
      <ul className="divide-y divide-border/70 border-y border-border/70">
        {visible.map((row) => (
          <li key={row.id} className="flex items-start justify-between gap-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <div className="min-w-0 truncate text-sm text-foreground">{row.title}</div>
                {row.subtitle ? (
                  <div className="shrink-0 text-xs text-muted-foreground">{row.subtitle}</div>
                ) : null}
              </div>
              {row.body ? (
                <div className="mt-1 text-sm leading-5 text-foreground">{row.body}</div>
              ) : null}
            </div>
            {row.meta ? <div className={cn('shrink-0 pt-0.5', metaText)}>{row.meta}</div> : null}
          </li>
        ))}
      </ul>
    </Section>
  )
}
