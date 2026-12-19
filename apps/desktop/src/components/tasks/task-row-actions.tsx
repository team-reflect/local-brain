import type { ReactNode } from 'react'
import { Archive, CalendarPlus, CircleCheck, Clock, MoreHorizontal, Unlink, XCircle } from 'lucide-react'
import type { TaskStatus } from '@local-brain/core'
import { Button } from '../button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'

const INLINE_STATUS_ACTIONS: ReadonlyArray<{ status: TaskStatus; label: string }> = [
  { status: 'open', label: 'Mark open' },
  { status: 'in_progress', label: 'Mark in progress' },
  { status: 'waiting', label: 'Mark waiting' },
  { status: 'blocked', label: 'Mark blocked' },
  { status: 'cancelled', label: 'Cancel task' },
]

/** Shared task shortcuts. A project also offers unlinking without archiving the task. */
export function TaskRowActions({
  task,
  terminal,
  disabled,
  onSnooze,
  onSetStatus,
  onArchive,
  onUnlink,
}: {
  task: { title: string; status: string }
  terminal: boolean
  disabled: boolean
  onSnooze: () => void
  onSetStatus: (status: TaskStatus) => void
  onArchive: () => void
  onUnlink?: () => void
}): ReactNode {
  return (
    <>
      {!terminal ? (
        <>
          <Button
            variant="ghost"
            size="sm"
            className="size-8 rounded-full px-0 text-muted-foreground hover:text-foreground"
            aria-label={`Snooze ${task.title} +7d`}
            title="Snooze +7d"
            disabled={disabled}
            onClick={onSnooze}
          >
            <CalendarPlus aria-hidden className="size-3.5" />
          </Button>
          {!onUnlink ? (
            <Button
              variant="ghost"
              size="sm"
              className="size-8 rounded-full px-0 text-muted-foreground hover:text-destructive"
              aria-label={`Cancel ${task.title}`}
              title="Cancel task"
              disabled={disabled}
              onClick={() => onSetStatus('cancelled')}
            >
              <XCircle aria-hidden className="size-3.5" />
            </Button>
          ) : null}
        </>
      ) : null}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="size-8 rounded-full px-0 text-muted-foreground hover:text-foreground"
            disabled={disabled}
            aria-label={`Actions for ${task.title}`}
          >
            <MoreHorizontal aria-hidden className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {!terminal ? (
            <DropdownMenuItem onSelect={onSnooze}>
              <CalendarPlus aria-hidden />
              Snooze +7d
            </DropdownMenuItem>
          ) : null}
          {INLINE_STATUS_ACTIONS.filter((action) => action.status !== task.status).map((action) => (
            <DropdownMenuItem key={action.status} onSelect={() => onSetStatus(action.status)}>
              {action.status === 'cancelled' ? (
                <XCircle aria-hidden />
              ) : action.status === 'waiting' || action.status === 'blocked' ? (
                <Clock aria-hidden />
              ) : (
                <CircleCheck aria-hidden />
              )}
              {action.label}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          {onUnlink ? (
            <DropdownMenuItem onSelect={onUnlink}>
              <Unlink aria-hidden />
              Unlink from project
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem variant="destructive" onSelect={onArchive}>
            <Archive aria-hidden />
            Archive task
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
