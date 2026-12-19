import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils'
import { TaskRowsTable, type TaskRowsTableProps } from './task-rows-table'

/** A collapsible group with an inset list and a live count excluding exiting rows. */
export function TaskBucketSection({
  title,
  overdue = false,
  headerAction,
  children,
  ...tableProps
}: TaskRowsTableProps & {
  title: string
  overdue?: boolean
  headerAction?: ReactNode
  children?: ReactNode
}): ReactNode {
  const [expanded, setExpanded] = useState(true)
  const count =
    tableProps.exitOnComplete && tableProps.completingIds?.size
      ? tableProps.tasks.filter((task) => !tableProps.completingIds?.has(task.id)).length
      : tableProps.tasks.length
  const Chevron = expanded ? ChevronDown : ChevronRight

  return (
    <section aria-label={title} className="shrink-0">
      <div className="mb-1 flex min-h-[34px] flex-wrap items-center justify-between gap-2">
        <h2 className={cn('text-xl font-semibold tracking-tight', overdue && 'text-destructive')}>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="flex min-h-8 items-center gap-2 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring"
          >
            {title}
            <span className="lb-tabular text-[17px] font-normal text-muted-foreground">{count}</span>
            <Chevron aria-hidden className="size-3.5 text-muted-foreground" />
          </button>
        </h2>
        {headerAction}
      </div>
      {expanded ? (
        <>
          {children}
          <TaskRowsTable {...tableProps} />
        </>
      ) : null}
    </section>
  )
}
