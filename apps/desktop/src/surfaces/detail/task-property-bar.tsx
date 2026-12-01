import type { KeyboardEvent, ReactNode } from 'react'
import { TASK_STATUSES, type Project } from '@local-brain/core'
import { Calendar, CheckCircle2, Clock, Flag, Folder } from 'lucide-react'
import { StatusBadge } from '../../components/badge'
import { Input } from '../../components/ui/input'
import { NativeSelect } from '../../components/ui/native-select'
import { getProjectColor } from '../../lib/project-colors'
import { formatRelativeDueDate, isTerminalTaskStatus } from '../../lib/task-utils'
import { cn } from '../../lib/utils'
import type { TaskForm } from './use-task-draft'

const PRIORITY_OPTIONS = [
  { value: '1', label: 'High' },
  { value: '2', label: 'Normal' },
  { value: '3', label: 'Low' },
] as const

export type EditableTaskField = keyof TaskForm

function blurOnEscape(event: KeyboardEvent<HTMLInputElement | HTMLSelectElement>): void {
  if (event.key === 'Escape') {
    event.currentTarget.blur()
  }
}

function priorityLabel(priority: string): string {
  if (!priority) return 'No priority'
  return (
    PRIORITY_OPTIONS.find((option) => option.value === priority)?.label ?? `Priority ${priority}`
  )
}

function statusLabel(status: string): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}

/** Compact inline-editable property pill bar for Task Detail. */
export function TaskPropertyBar({
  form,
  error,
  today,
  projects,
  activeField,
  onActivateField,
  onCloseField,
  onPatchStatus,
  onPatchForm,
}: {
  form: TaskForm
  error: string | null
  today: string
  projects: readonly Project[] | undefined
  activeField: EditableTaskField | null
  onActivateField: (field: EditableTaskField) => void
  onCloseField: () => void
  onPatchStatus: (status: string) => void
  onPatchForm: (patch: Partial<TaskForm>) => void
}): ReactNode {
  const currentProjectName = projects?.find((project) => project.id === form.projectId)?.name ?? null
  const projectDisplay = form.projectId ? (currentProjectName ?? 'Current project') : 'No project'
  const projectColor = currentProjectName ? getProjectColor(currentProjectName) : null
  const isTerminal = isTerminalTaskStatus(form.status)
  const dueFormatted = formatRelativeDueDate(form.dueAt || null, today, isTerminal)

  return (
    <div
      aria-label="Task properties"
      className="flex flex-wrap items-center gap-1.5 border-y border-border/70 py-2.5"
    >
      {activeField === 'status' ? (
        <NativeSelect
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          aria-label="Status"
          value={form.status}
          onBlur={onCloseField}
          onKeyDown={blurOnEscape}
          onChange={(event) => onPatchStatus(event.currentTarget.value)}
          className="h-7 w-auto py-0 text-xs"
        >
          {TASK_STATUSES.map((status) => (
            <option key={status} value={status}>
              {statusLabel(status)}
            </option>
          ))}
        </NativeSelect>
      ) : (
        <button
          type="button"
          onClick={() => onActivateField('status')}
          aria-label="Edit status"
          className="inline-flex h-7 items-center rounded-full border border-transparent px-1 transition-colors hover:border-border hover:bg-secondary/60"
        >
          <StatusBadge status={form.status} />
        </button>
      )}

      {activeField === 'priority' ? (
        <NativeSelect
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          aria-label="Priority"
          aria-invalid={error === 'Priority must be a whole number' ? true : undefined}
          value={form.priority}
          onBlur={onCloseField}
          onKeyDown={blurOnEscape}
          onChange={(event) => onPatchForm({ priority: event.currentTarget.value })}
          className="h-7 w-auto py-0 text-xs"
        >
          <option value="">No priority</option>
          {PRIORITY_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
          {form.priority && !PRIORITY_OPTIONS.some((option) => option.value === form.priority) ? (
            <option value={form.priority}>{`Current priority (${form.priority})`}</option>
          ) : null}
        </NativeSelect>
      ) : (
        <button
          type="button"
          onClick={() => onActivateField('priority')}
          aria-label="Edit priority"
          className={cn(
            'inline-flex h-7 items-center gap-1.5 rounded-full border border-border/80 bg-secondary/40 px-2.5 text-xs font-medium transition-colors hover:bg-secondary',
            form.priority === '1'
              ? 'border-destructive/30 bg-destructive/10 text-destructive'
              : form.priority
                ? 'text-foreground'
                : 'text-muted-foreground',
          )}
        >
          <Flag aria-hidden className="size-3 shrink-0" />
          <span>{priorityLabel(form.priority)}</span>
        </button>
      )}

      {activeField === 'projectId' ? (
        <NativeSelect
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          aria-label="Project"
          value={form.projectId}
          onBlur={onCloseField}
          onKeyDown={blurOnEscape}
          onChange={(event) => onPatchForm({ projectId: event.currentTarget.value })}
          className="h-7 w-auto py-0 text-xs"
        >
          <option value="">No project</option>
          {projects?.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
          {form.projectId && !projects?.some((project) => project.id === form.projectId) ? (
            <option value={form.projectId}>Current project</option>
          ) : null}
        </NativeSelect>
      ) : (
        <button
          type="button"
          onClick={() => onActivateField('projectId')}
          aria-label="Edit project"
          className={cn(
            'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors',
            projectColor
              ? cn('border-transparent', projectColor.badge, 'hover:opacity-90')
              : 'border-border/80 bg-secondary/40 text-muted-foreground hover:bg-secondary hover:text-foreground',
          )}
        >
          {projectColor ? (
            <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', projectColor.dot)} />
          ) : (
            <Folder aria-hidden className="size-3 shrink-0" />
          )}
          <span className="max-w-36 truncate">{projectDisplay}</span>
        </button>
      )}

      {activeField === 'dueAt' ? (
        <Input
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          type="date"
          aria-label="Due"
          value={form.dueAt}
          onBlur={onCloseField}
          onKeyDown={blurOnEscape}
          onChange={(event) => onPatchForm({ dueAt: event.currentTarget.value })}
          className="tabular-nums h-7 w-auto px-2 py-0 font-mono text-xs"
        />
      ) : (
        <button
          type="button"
          onClick={() => onActivateField('dueAt')}
          aria-label="Edit due"
          className={cn(
            'tabular-nums inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 font-mono text-[11px] font-medium transition-colors',
            dueFormatted?.tone === 'danger'
              ? 'border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/15'
              : dueFormatted?.tone === 'warning'
                ? 'border-amber-500/30 bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
                : form.dueAt
                  ? 'border-border/80 bg-secondary/40 text-foreground hover:bg-secondary'
                  : 'border-border/80 bg-secondary/40 text-muted-foreground hover:bg-secondary',
          )}
        >
          <Calendar aria-hidden className="size-3 shrink-0" />
          <span>{dueFormatted ? dueFormatted.label : 'Due —'}</span>
        </button>
      )}

      {activeField === 'scheduledFor' ? (
        <Input
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          type="date"
          aria-label="Scheduled"
          value={form.scheduledFor}
          onBlur={onCloseField}
          onKeyDown={blurOnEscape}
          onChange={(event) => onPatchForm({ scheduledFor: event.currentTarget.value })}
          className="tabular-nums h-7 w-auto px-2 py-0 font-mono text-xs"
        />
      ) : (
        <button
          type="button"
          onClick={() => onActivateField('scheduledFor')}
          aria-label="Edit scheduled"
          className={cn(
            'tabular-nums inline-flex h-7 items-center gap-1.5 rounded-full border border-border/80 bg-secondary/40 px-2.5 font-mono text-[11px] font-medium transition-colors hover:bg-secondary',
            form.scheduledFor ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          <Clock aria-hidden className="size-3 shrink-0" />
          <span>{form.scheduledFor ? `Scheduled ${form.scheduledFor}` : 'Schedule —'}</span>
        </button>
      )}

      {activeField === 'completedAt' ? (
        <Input
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          type="date"
          aria-label="Completed"
          value={form.completedAt}
          onBlur={onCloseField}
          onKeyDown={blurOnEscape}
          onChange={(event) => onPatchForm({ completedAt: event.currentTarget.value })}
          className="tabular-nums h-7 w-auto px-2 py-0 font-mono text-xs"
        />
      ) : (
        <button
          type="button"
          onClick={() => onActivateField('completedAt')}
          aria-label="Edit completed"
          className={cn(
            'tabular-nums inline-flex h-7 items-center gap-1.5 rounded-full border border-border/80 bg-secondary/40 px-2.5 font-mono text-[11px] font-medium transition-colors hover:bg-secondary',
            form.completedAt ? 'text-emerald-700 dark:text-emerald-300' : 'text-muted-foreground',
          )}
        >
          <CheckCircle2 aria-hidden className="size-3 shrink-0" />
          <span>{form.completedAt ? `Done ${form.completedAt}` : '—'}</span>
        </button>
      )}
    </div>
  )
}
