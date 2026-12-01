import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import type { LinkedRecord } from '@local-brain/core'

const UNLINK_BTN =
  'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:text-destructive focus:opacity-100 group-hover:opacity-100'

/** Framed elevated card section used across the Project Detail workspace. */
export function ProjectSectionCard({
  ariaLabel,
  title,
  icon,
  count,
  action,
  children,
}: {
  ariaLabel: string
  title: string
  icon?: ReactNode
  count?: number
  action?: ReactNode
  children: ReactNode
}): ReactNode {
  return (
    <section aria-label={ariaLabel} className="lb-card-elevated rounded-xl">
      <div className="flex items-center justify-between gap-2 border-b border-border/80 px-4 py-3">
        <div className="flex items-center gap-2">
          {icon}
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">{title}</h2>
          {count !== undefined ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
              {count}
            </span>
          ) : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** Hover-revealed unlink icon button for Project Detail rows. */
export function ProjectUnlinkButton({
  record,
  onUnlink,
}: {
  record: LinkedRecord
  onUnlink: (record: LinkedRecord) => void
}): ReactNode {
  return (
    <button
      type="button"
      onClick={() => onUnlink(record)}
      aria-label={`Unlink ${record.title}`}
      title="Unlink"
      className={UNLINK_BTN}
    >
      <X aria-hidden className="size-3.5" />
    </button>
  )
}

/** Standard linked-record row inside a {@link ProjectSectionCard}. */
export function ProjectLinkedRow({
  record,
  onOpen,
  onUnlink,
  trailing,
}: {
  record: LinkedRecord
  onOpen: () => void
  onUnlink: (record: LinkedRecord) => void
  trailing?: ReactNode
}): ReactNode {
  return (
    <li className="group flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-secondary/60">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center justify-between gap-3 py-1 text-left text-sm"
      >
        <span className="truncate text-foreground">{record.title}</span>
        {trailing}
      </button>
      <ProjectUnlinkButton record={record} onUnlink={onUnlink} />
    </li>
  )
}
