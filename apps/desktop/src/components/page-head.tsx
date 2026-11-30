import type { ReactNode } from 'react'
import { sectionLabel } from '../lib/ui'

/** Props for {@link PageHead}. */
export interface PageHeadProps {
  eyebrow?: string
  title: string
  subtitle?: ReactNode
  leading?: ReactNode
  actions?: ReactNode
}

/** Route header with a readable title and actions that wrap in narrow panes. */
export function PageHead({
  eyebrow,
  title,
  subtitle,
  leading,
  actions,
}: PageHeadProps): ReactNode {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3 border-b border-border/70 pb-3.5">
      <div className="flex min-w-0 flex-1 basis-48 items-center gap-3">
        {leading ? <div className="shrink-0">{leading}</div> : null}
        <div className="min-w-0 flex-1">
          {eyebrow ? <p className={sectionLabel}>{eyebrow}</p> : null}
          <h1 className="mt-1 text-xl font-semibold tracking-[-0.02em] text-balance text-foreground [overflow-wrap:anywhere]">
            {title}
          </h1>
          {subtitle ? <div className="mt-1 text-xs leading-relaxed text-muted-foreground">{subtitle}</div> : null}
        </div>
      </div>
      {actions ? <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  )
}
