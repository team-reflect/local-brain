import type { ReactNode } from 'react'
import { Calendar } from 'lucide-react'
import { formatShortCalendarDate } from '../../lib/date-format'
import { formatRelativeDueDate } from '../../lib/task-utils'
import { cn } from '../../lib/utils'

/** A compact relative deadline with an explicit overdue label for assistive technology. */
export function TaskDate({
  dueAt,
  today,
  completed = false,
  showIcon = false,
  fallback = null,
}: {
  dueAt: string | null
  today: string
  completed?: boolean
  showIcon?: boolean
  fallback?: ReactNode
}): ReactNode {
  const due = formatRelativeDueDate(dueAt, today, completed)
  if (!due || !dueAt) return fallback
  const date = dueAt.slice(0, 10)
  return (
    <time
      dateTime={date}
      title={due.isOverdue ? due.label : date}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 text-xs whitespace-nowrap tabular-nums',
        due.isOverdue
          ? 'text-destructive'
          : !completed && date === today
            ? 'text-primary'
            : 'text-muted-foreground',
      )}
    >
      {showIcon ? <Calendar aria-hidden size={14} /> : null}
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
