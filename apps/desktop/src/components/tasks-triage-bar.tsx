import { useState, type ReactNode } from 'react'
import { XCircle } from 'lucide-react'
import type { Project } from '@local-brain/core'
import { Button } from './button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { NativeSelect } from './ui/native-select'
import { cn } from '../lib/utils'
import type { TaskRouteView } from '../routing/route'

/** Sentinel project filter matching every task regardless of project. */
export const PROJECT_FILTER_ALL = '__all__'

/** Sentinel project filter matching tasks with no assigned project. */
export const PROJECT_FILTER_NONE = '__none__'

/** Ordered task triage views rendered in the Tasks filter bar. */
export const TASK_VIEWS: ReadonlyArray<{ readonly key: TaskRouteView; readonly label: string }> = [
  { key: 'active', label: 'Active' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'stale', label: 'Stale (>30d)' },
  { key: 'completed', label: 'Completed' },
  { key: 'all', label: 'All' },
]

/** Task view key supported by the Tasks triage bar. */
export type TaskView = TaskRouteView

/** Return the user-facing label for a {@link TaskView}. */
export function taskViewLabel(view: TaskView): string {
  return TASK_VIEWS.find((option) => option.key === view)?.label ?? view
}

/** Loading/availability state of the task list behind the triage bar. */
export type TasksSummaryState = 'loading' | 'error' | 'ready'

/** Props for {@link TasksTriageBar}. */
export interface TasksTriageBarProps {
  /** Currently selected task view pill. */
  view: TaskView
  /** Called when the user selects another view pill. */
  onViewChange: (view: TaskView) => void
  /** Currently selected project filter value (`PROJECT_FILTER_ALL`, `PROJECT_FILTER_NONE`, or a project ID). */
  projectFilter: string
  /** Called when the user picks a different project filter. */
  onProjectFilterChange: (projectFilter: string) => void
  /** Projects offered in the project filter dropdown. */
  projects: readonly Project[]
  /** Number of tasks currently visible after applying view and project filters. */
  visibleCount: number
  /** Whether the underlying task query is loading, errored, or ready. */
  tasksState: TasksSummaryState
  /** Whether a bulk stale-task cancellation mutation is currently running. */
  bulkCancelPending: boolean
  /** Trigger bulk cancellation of the visible stale tasks; invokes `onSuccess` when complete. */
  onConfirmCancelStale: (onSuccess: () => void) => void
}

/**
 * Filter bar and stale-task triage controls for the Tasks surface: count summary,
 * project dropdown, view pills, stale (>30d) callout banner, and confirmation dialog.
 */
export function TasksTriageBar({
  view,
  onViewChange,
  projectFilter,
  onProjectFilterChange,
  projects,
  visibleCount,
  tasksState,
  bulkCancelPending,
  onConfirmCancelStale,
}: TasksTriageBarProps): ReactNode {
  const [confirmStaleOpen, setConfirmStaleOpen] = useState(false)
  const taskNoun = visibleCount === 1 ? 'task' : 'tasks'

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <p className="font-mono text-[11px] text-muted-foreground">
            {formatTasksCountSummary(tasksState, visibleCount)}
          </p>
          <NativeSelect
            aria-label="Filter by project"
            value={projectFilter}
            onChange={(event) => onProjectFilterChange(event.target.value)}
            className="h-7 w-auto min-w-36 py-0 text-xs"
          >
            <option value={PROJECT_FILTER_ALL}>All projects</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
            <option value={PROJECT_FILTER_NONE}>No project</option>
          </NativeSelect>
        </div>

        <div className="flex flex-wrap items-center gap-1" aria-label="Task views">
          {TASK_VIEWS.map((option) => (
            <button
              key={option.key}
              type="button"
              onClick={() => onViewChange(option.key)}
              aria-pressed={view === option.key}
              className={cn(
                'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                view === option.key
                  ? 'bg-secondary text-foreground'
                  : 'text-muted-foreground hover:bg-secondary/60',
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {view === 'stale' && visibleCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary/40 px-3 py-2 text-xs">
          <span className="text-muted-foreground">
            <span className="font-mono font-medium text-foreground">{visibleCount}</span>{' '}
            stale undated {taskNoun} with no updates in over 30 days.
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={bulkCancelPending}
            onClick={() => setConfirmStaleOpen(true)}
          >
            <XCircle aria-hidden className="size-3.5" />
            Cancel all stale
          </Button>
        </div>
      ) : null}

      <Dialog open={confirmStaleOpen} onOpenChange={setConfirmStaleOpen}>
        <DialogContent className="max-w-md p-5" placement="center">
          <DialogTitle>Cancel stale tasks</DialogTitle>
          <DialogDescription className="mt-1.5 leading-5">
            Mark {visibleCount} stale undated {taskNoun} (no due date and unchanged for over 30
            days) as cancelled? Cancelled tasks stay searchable in the All view.
          </DialogDescription>
          <div className="mt-4 flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={bulkCancelPending}
              onClick={() => setConfirmStaleOpen(false)}
            >
              Keep tasks
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={bulkCancelPending}
              onClick={() => onConfirmCancelStale(() => setConfirmStaleOpen(false))}
            >
              {bulkCancelPending ? 'Cancelling…' : `Cancel ${visibleCount} stale ${taskNoun}`}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

function formatTasksCountSummary(state: TasksSummaryState, visibleCount: number): string {
  switch (state) {
    case 'ready':
      return `${visibleCount} ${visibleCount === 1 ? 'task' : 'tasks'}`
    case 'error':
      return 'Tasks unavailable'
    case 'loading':
      return 'Loading tasks'
  }
}
