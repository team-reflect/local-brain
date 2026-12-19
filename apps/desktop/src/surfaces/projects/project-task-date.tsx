import type { ReactNode } from 'react'
import { formatShortCalendarDate } from '../../lib/date-format'
import { formatRelativeDueDate } from '../../lib/task-utils'
import { cn } from '../../lib/utils'

/** Show the same relative deadline on the overview and in the project task list. */
export function ProjectTaskDate({
  dueAt,
  today,
  completed = false,
}: {
  dueAt: string
  today: string
  completed?: boolean
}): ReactNode {
  const due = formatRelativeDueDate(dueAt, today, completed)
  if (!due) return null
  const date = dueAt.slice(0, 10)
  return (
    <time
      dateTime={date}
      title={due.isOverdue ? due.label : date}
      className={cn(
        'shrink-0 text-[13px] tabular-nums',
        due.isOverdue
          ? 'text-destructive'
          : !completed && date === today
            ? 'text-primary'
            : 'text-muted-foreground',
      )}
    >
      {due.isOverdue ? (
        <>
          <span className="sr-only">Overdue </span>
          {formatShortCalendarDate(date, today)}
        </>
      ) : (
        due.label
      )}
    </time>
  )
}
