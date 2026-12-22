import { useEffect, useRef, useState, type ReactNode } from 'react'
import { localDateString } from '@local-brain/core'
import { AlertCircle, Loader2 } from 'lucide-react'
import { InlineEditableTextarea } from '../../components/inline-edit-textarea'
import { TaskCompletionControl } from '../../components/task-completion-control'
import { COMPLETION_EXIT_LINGER_MS } from '../../components/task-completion-feedback'
import { Input } from '../../components/ui/input'
import { localCalendarDay } from '../../lib/date-format'
import { useProjects, type TaskWithIdentity } from '../../lib/queries'
import { isTerminalTaskStatus } from '../../lib/task-utils'
import { cn } from '../../lib/utils'
import { TaskPropertyBar, type EditableTaskField } from './task-property-bar'
import { todayDate, useTaskDraft, type TaskDraft } from './use-task-draft'

function SaveIndicator({ state }: { state: TaskDraft['saveState'] }): ReactNode {
  if (state === 'saving') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 aria-hidden className="size-3.5 animate-spin" />
        Saving
      </span>
    )
  }
  if (state === 'error') {
    return <span className="text-xs text-destructive">Not saved</span>
  }
  return null
}

function displayTitle(title: string): string {
  return title.trim() || 'Untitled task'
}

/** Inline-editable header, property bar, and notes editor for one Task Detail record. */
export function TaskInlineEditor({ task }: { task: TaskWithIdentity }): ReactNode {
  const projects = useProjects()
  const { form, error, saveState, patchForm, flush } = useTaskDraft(task)
  const [activeField, setActiveField] = useState<EditableTaskField | null>(null)
  const [completionPending, setCompletionPending] = useState(false)
  const [completingWash, setCompletingWash] = useState(false)
  const prevStatusRef = useRef(form.status)
  const today = localDateString()

  useEffect(() => {
    const previous = prevStatusRef.current
    prevStatusRef.current = form.status
    const reducedMotion =
      globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    if (previous !== 'done' && form.status === 'done' && !reducedMotion) {
      setCompletingWash(true)
      const timer = setTimeout(() => setCompletingWash(false), COMPLETION_EXIT_LINGER_MS)
      return () => clearTimeout(timer)
    }
    if (form.status !== 'done') {
      setCompletingWash(false)
    }
    return undefined
  }, [form.status])

  function patchStatus(status: string): void {
    patchForm({
      status,
      completedAt:
        status === 'done'
          ? form.completedAt || localCalendarDay(task.completedAt) || todayDate()
          : '',
    })
  }

  function closeActiveField(): void {
    setActiveField(null)
    void flush()
  }

  const isTerminal = isTerminalTaskStatus(form.status)

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <TaskCompletionControl
            id={task.id}
            title={displayTitle(form.title)}
            status={form.status}
            disabled={saveState !== 'idle'}
            onPendingChange={setCompletionPending}
          />
          <span>{form.status === 'done' ? 'Completed' : 'Mark complete'}</span>
        </span>
        <SaveIndicator state={saveState} />
      </div>

      <fieldset
        aria-label="Task details"
        aria-busy={completionPending}
        disabled={completionPending}
        className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0 disabled:opacity-60"
      >
        <div
          data-completing={completingWash ? 'true' : undefined}
          className={cn('min-w-0 rounded-lg', completingWash && 'lb-row-completing-wash')}
        >
          {activeField === 'title' ? (
            <Input
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              aria-label="Title"
              aria-invalid={error === 'Title is required' ? true : undefined}
              value={form.title}
              onBlur={closeActiveField}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === 'Escape') {
                  event.currentTarget.blur()
                }
              }}
              onChange={(event) => patchForm({ title: event.currentTarget.value })}
              className="h-auto px-2 py-1 text-xl font-semibold tracking-tight text-foreground"
            />
          ) : (
            <h1
              className={cn(
                'text-xl font-semibold tracking-tight text-balance line-through [overflow-wrap:anywhere] transition-[color,text-decoration-color,opacity] duration-[220ms] ease-[cubic-bezier(0.23,1,0.32,1)]',
                isTerminal
                  ? 'text-muted-foreground decoration-current/70'
                  : 'text-foreground decoration-transparent',
              )}
            >
              <button
                type="button"
                onClick={() => setActiveField('title')}
                aria-label="Edit title"
                className="-mx-2 block w-[calc(100%+1rem)] rounded-lg px-2 py-1 text-left transition-colors hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
              >
                {displayTitle(form.title)}
              </button>
            </h1>
          )}
        </div>

        <TaskPropertyBar
          form={form}
          error={error}
          today={today}
          projects={projects.data}
          activeField={activeField}
          onActivateField={setActiveField}
          onCloseField={closeActiveField}
          onPatchStatus={patchStatus}
          onPatchForm={patchForm}
        />

        {error ? (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertCircle aria-hidden className="size-3.5" />
            {error}
          </p>
        ) : null}

        <InlineEditableTextarea
          label="Description"
          display={form.description || 'Click to add notes or details…'}
          value={form.description}
          muted={!form.description}
          isEditing={activeField === 'description'}
          onEdit={() => setActiveField('description')}
          onBlur={closeActiveField}
          onChange={(description) => patchForm({ description })}
          rows={5}
          inputClassName="min-h-24 leading-normal"
          displayClassName="min-h-16 rounded-lg border border-border/70 bg-secondary/20 px-3 py-2 leading-normal"
        />
      </fieldset>
    </div>
  )
}
