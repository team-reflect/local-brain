import { useState, type ReactNode } from 'react'
import {
  localDateString,
  TASK_STATUSES,
  type LinkedRecord,
} from '@local-brain/core'
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Clock,
  Flag,
  Folder,
  Loader2,
} from 'lucide-react'
import { StatusBadge } from '../../components/badge'
import { DetailPage } from '../../components/detail-page'
import { InlineEditableTextarea } from '../../components/inline-edit-textarea'
import { useInspector, type InspectorTargetKind } from '../../components/inspector-sheet'
import { LinkedRecords } from '../../components/linked-records'
import { TaskCompletionControl } from '../../components/task-completion-control'
import { Input } from '../../components/ui/input'
import { NativeSelect } from '../../components/ui/native-select'
import { getProjectColor } from '../../lib/project-colors'
import {
  useProjects,
  useTask,
  useTaskLinks,
  useUnlinkFrom,
  type TaskWithIdentity,
} from '../../lib/queries'
import { cn } from '../../lib/utils'
import {
  formatRelativeDueDate,
  isTerminalTaskStatus,
} from '../today-task-groups'
import { todayDate, useTaskDraft } from './use-task-draft'

const PRIORITY_OPTIONS = [
  { value: '1', label: 'High' },
  { value: '2', label: 'Normal' },
  { value: '3', label: 'Low' },
] as const

type EditableField = keyof ReturnType<typeof useTaskDraft>['form']
type SaveState = ReturnType<typeof useTaskDraft>['saveState']

function toInspectorKind(kind: LinkedRecord['kind']): InspectorTargetKind | null {
  switch (kind) {
    case 'task':
    case 'person':
    case 'organization':
    case 'document':
    case 'interaction':
    case 'project':
      return kind
    default:
      return null
  }
}

/** Task detail view: single inline-editable title, compact property pill bar, notes, and evidence links. */
export function TaskDetail({ id }: { id: string }): ReactNode {
  const task = useTask(id)
  const links = useTaskLinks(id)
  const onUnlink = useUnlinkFrom({ kind: 'task', id })
  const inspector = useInspector()

  const onOpenLinkedRecord =
    inspector.target !== null
      ? (record: LinkedRecord): void => {
          const kind = toInspectorKind(record.kind)
          if (kind) inspector.openInspector({ kind, id: record.id })
        }
      : undefined

  return (
    <DetailPage query={task} notFoundTitle="Task not found">
      {(t) => (
        <>
          <TaskInlineEditor
            key={`${t.databaseIdentity.databasePath}:${t.databaseIdentity.generation}:${t.id}`}
            task={t}
          />
          {links.data ? (
            <div className="flex flex-col gap-5 border-t border-border/70 pt-4">
              {links.data.assignees.length > 0 ? (
                <LinkedRecords
                  title="Assigned to"
                  records={links.data.assignees}
                  onUnlink={onUnlink}
                  {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
                />
              ) : null}
              <LinkedRecords
                title="People"
                records={links.data.people.filter((p) => p.subtitle !== 'assignee')}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
              <LinkedRecords
                title="Project"
                records={links.data.projects}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
              <LinkedRecords
                title="Documents"
                records={links.data.documents}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
              <LinkedRecords
                title="Interactions"
                records={links.data.interactions}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
            </div>
          ) : null}
        </>
      )}
    </DetailPage>
  )
}

function TaskInlineEditor({ task }: { task: TaskWithIdentity }): ReactNode {
  const projects = useProjects()
  const { form, error, saveState, patchForm, flush } = useTaskDraft(task)
  const [activeField, setActiveField] = useState<EditableField | null>(null)
  const [completionPending, setCompletionPending] = useState(false)
  const today = localDateString()

  function patchStatus(status: string): void {
    patchForm({
      status,
      completedAt:
        status === 'done'
          ? form.completedAt || task.completedAt?.slice(0, 10) || todayDate()
          : '',
    })
  }

  function closeActiveField(): void {
    setActiveField(null)
    void flush()
  }

  const currentProjectName = projects.data?.find((project) => project.id === form.projectId)?.name ?? null
  const projectDisplay = form.projectId ? currentProjectName ?? 'Current project' : 'No project'
  const projectColor = currentProjectName ? getProjectColor(currentProjectName) : null
  const isTerminal = isTerminalTaskStatus(form.status)
  const dueFormatted = formatRelativeDueDate(form.dueAt || null, today, isTerminal)

  return (
    <div className="flex flex-col gap-4">
      {/* Top action strip: completion toggle outside disabled fieldset + live save indicator */}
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
        {/* Single inline-editable header title (never duplicated below) */}
        <div className="min-w-0">
          {activeField === 'title' ? (
            <Input
              autoFocus
              aria-label="Title"
              aria-invalid={error === 'Title is required' ? true : undefined}
              value={form.title}
              onBlur={closeActiveField}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.currentTarget.blur()
                }
              }}
              onChange={(event) => patchForm({ title: event.currentTarget.value })}
              className="h-auto px-2 py-1 text-xl font-semibold tracking-tight text-foreground"
            />
          ) : (
            <button
              type="button"
              onClick={() => setActiveField('title')}
              aria-label="Edit title"
              className="-mx-2 block w-[calc(100%+1rem)] rounded-lg px-2 py-1 text-left transition-colors hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
            >
              <h1
                className={cn(
                  'text-xl font-semibold tracking-tight text-balance text-foreground [overflow-wrap:anywhere]',
                  isTerminal && 'text-muted-foreground line-through',
                )}
              >
                {displayTitle(form.title)}
              </h1>
            </button>
          )}
        </div>

        {/* Compact inline property pill bar */}
        <div
          aria-label="Task properties"
          className="flex flex-wrap items-center gap-1.5 border-y border-border/70 py-2.5"
        >
          {/* Status */}
          {activeField === 'status' ? (
            <NativeSelect
              autoFocus
              aria-label="Status"
              value={form.status}
              onBlur={closeActiveField}
              onChange={(event) => patchStatus(event.currentTarget.value)}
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
              onClick={() => setActiveField('status')}
              aria-label="Edit status"
              className="inline-flex h-7 items-center rounded-full border border-transparent px-1 transition-colors hover:border-border hover:bg-secondary/60"
            >
              <StatusBadge status={form.status} />
            </button>
          )}

          {/* Priority */}
          {activeField === 'priority' ? (
            <NativeSelect
              autoFocus
              aria-label="Priority"
              aria-invalid={error === 'Priority must be a whole number' ? true : undefined}
              value={form.priority}
              onBlur={closeActiveField}
              onChange={(event) => patchForm({ priority: event.currentTarget.value })}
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
              onClick={() => setActiveField('priority')}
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

          {/* Project */}
          {activeField === 'projectId' ? (
            <NativeSelect
              autoFocus
              aria-label="Project"
              value={form.projectId}
              onBlur={closeActiveField}
              onChange={(event) => patchForm({ projectId: event.currentTarget.value })}
              className="h-7 w-auto py-0 text-xs"
            >
              <option value="">No project</option>
              {projects.data?.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
              {form.projectId && !projects.data?.some((project) => project.id === form.projectId) ? (
                <option value={form.projectId}>Current project</option>
              ) : null}
            </NativeSelect>
          ) : (
            <button
              type="button"
              onClick={() => setActiveField('projectId')}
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

          {/* Due date */}
          {activeField === 'dueAt' ? (
            <Input
              autoFocus
              type="date"
              aria-label="Due"
              value={form.dueAt}
              onBlur={closeActiveField}
              onChange={(event) => patchForm({ dueAt: event.currentTarget.value })}
              className="lb-tabular h-7 w-auto px-2 py-0 font-mono text-xs"
            />
          ) : (
            <button
              type="button"
              onClick={() => setActiveField('dueAt')}
              aria-label="Edit due"
              className={cn(
                'lb-tabular inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 font-mono text-[11px] font-medium transition-colors',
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

          {/* Scheduled */}
          {activeField === 'scheduledFor' ? (
            <Input
              autoFocus
              type="date"
              aria-label="Scheduled"
              value={form.scheduledFor}
              onBlur={closeActiveField}
              onChange={(event) => patchForm({ scheduledFor: event.currentTarget.value })}
              className="lb-tabular h-7 w-auto px-2 py-0 font-mono text-xs"
            />
          ) : (
            <button
              type="button"
              onClick={() => setActiveField('scheduledFor')}
              aria-label="Edit scheduled"
              className={cn(
                'lb-tabular inline-flex h-7 items-center gap-1.5 rounded-full border border-border/80 bg-secondary/40 px-2.5 font-mono text-[11px] font-medium transition-colors hover:bg-secondary',
                form.scheduledFor ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              <Clock aria-hidden className="size-3 shrink-0" />
              <span>{form.scheduledFor ? `Scheduled ${form.scheduledFor}` : 'Schedule —'}</span>
            </button>
          )}

          {/* Completed date */}
          {activeField === 'completedAt' ? (
            <Input
              autoFocus
              type="date"
              aria-label="Completed"
              value={form.completedAt}
              onBlur={closeActiveField}
              onChange={(event) => patchForm({ completedAt: event.currentTarget.value })}
              className="lb-tabular h-7 w-auto px-2 py-0 font-mono text-xs"
            />
          ) : (
            <button
              type="button"
              onClick={() => setActiveField('completedAt')}
              aria-label="Edit completed"
              className={cn(
                'lb-tabular inline-flex h-7 items-center gap-1.5 rounded-full border border-border/80 bg-secondary/40 px-2.5 font-mono text-[11px] font-medium transition-colors hover:bg-secondary',
                form.completedAt ? 'text-emerald-700 dark:text-emerald-300' : 'text-muted-foreground',
              )}
            >
              <CheckCircle2 aria-hidden className="size-3 shrink-0" />
              <span>{form.completedAt ? `Done ${form.completedAt}` : '—'}</span>
            </button>
          )}
        </div>

        {error ? (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertCircle aria-hidden className="size-3.5" />
            {error}
          </p>
        ) : null}

        {/* Clean notes / description editor */}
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
          inputClassName="min-h-28 leading-6"
          displayClassName="min-h-20 rounded-lg border border-border/70 bg-secondary/20 px-3 py-2.5 leading-6"
        />
      </fieldset>
    </div>
  )
}

function SaveIndicator({ state }: { state: SaveState }): ReactNode {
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

function priorityLabel(priority: string): string {
  if (!priority) return 'No priority'
  return PRIORITY_OPTIONS.find((option) => option.value === priority)?.label ?? `Priority ${priority}`
}

function statusLabel(status: string): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}
