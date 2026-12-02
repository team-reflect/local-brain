import type { ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils'
import { TaskRowsTable, type TaskRowsTableProps } from './task-rows-table'

/** Collapsible or static grouped card wrapping a {@link TaskRowsTable}. */
export function TaskBucketSection({
  title,
  tone = 'default',
  collapsible = false,
  expanded = true,
  onToggleExpanded,
  headerAction,
  ...tableProps
}: TaskRowsTableProps & {
  title: string
  tone?: 'default' | 'danger'
  collapsible?: boolean
  expanded?: boolean
  onToggleExpanded?: () => void
  headerAction?: ReactNode
}): ReactNode {
  const badgeCount =
    tableProps.exitOnComplete && tableProps.completingIds && tableProps.completingIds.size > 0
      ? tableProps.tasks.filter((task) => !tableProps.completingIds?.has(task.id)).length
      : tableProps.tasks.length

  return (
    <section
      aria-label={title}
      className={cn(
        'shrink-0 overflow-hidden rounded-xl border bg-card',
        tone === 'danger' ? 'border-destructive/25' : 'border-border',
      )}
    >
      <div
        className={cn(
          'flex items-center justify-between gap-2 border-b px-3.5 py-2',
          tone === 'danger'
            ? 'border-destructive/20 bg-destructive/5'
            : 'border-border/80 bg-secondary/35',
          !expanded && 'border-b-0',
        )}
      >
        {collapsible && onToggleExpanded ? (
          <h2
            className={cn(
              'text-xs font-semibold tracking-tight',
              tone === 'danger' ? 'text-destructive' : 'text-foreground',
            )}
          >
            <button
              type="button"
              aria-expanded={expanded}
              onClick={onToggleExpanded}
              className="flex items-center gap-1.5 text-left"
            >
              {expanded ? (
                <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
              ) : (
                <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
              )}
              <span>{title}</span>
            </button>
          </h2>
        ) : (
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold tracking-tight text-foreground">{title}</h2>
            <span className="tabular-nums rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {badgeCount}
            </span>
          </div>
        )}
        {headerAction}
      </div>
      {expanded ? <TaskRowsTable {...tableProps} /> : null}
    </section>
  )
}
