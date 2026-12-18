import { useState, type ReactNode } from 'react'
import { ListFilter, XCircle } from 'lucide-react'
import type { Project } from '@local-brain/core'
import { NativeSelect } from './ui/native-select'
import { cn } from '../lib/utils'
import type { TaskRouteView } from '../routing/route'
import { WorkspaceToolbar } from './workspace-toolbar'
import { Button } from './button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'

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
  onNewTask: () => void
  /** Currently selected task view pill. */
  view: TaskView
  /** Called when the user selects another view pill. */
  onViewChange: (view: TaskView) => void
  /** Currently selected project filter value (`PROJECT_FILTER_ALL`, `PROJECT_FILTER_NONE`, or a project ID). */
  projectFilter: string
  /** Called when the user picks a different project filter. */
  onProjectFilterChange: (projectFilter: string) => void
  /** Projects offered in the project filter. */
  projects: readonly Project[]
  /** Optional counts per view for subtle tab pills. */
  viewCounts?: Partial<Record<TaskView, number>>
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
 * Filter bar and stale-task triage controls for the Tasks surface: segmented
 * view tabs, project picker, count
 * summary, stale (>30d) callout banner, and bulk confirmation dialog.
 */
export function TasksTriageBar({
  onNewTask,
  view,
  onViewChange,
  projectFilter,
  onProjectFilterChange,
  projects,
  viewCounts,
  visibleCount,
  tasksState,
  bulkCancelPending,
  onConfirmCancelStale,
}: TasksTriageBarProps): ReactNode {
  const [confirmStaleOpen, setConfirmStaleOpen] = useState(false)
  const taskNoun = visibleCount === 1 ? 'task' : 'tasks'

  return (
    <>
      <WorkspaceToolbar
        title="Tasks"
        onAdd={onNewTask}
        controls={
          <div
            role="group"
            aria-label="Task views"
            className="lb-segmented-track"
          >
            {TASK_VIEWS.map((option) => {
              const active = view === option.key
              const count = viewCounts?.[option.key]
              return (
                <button
                  key={option.key}
                  type="button"
                  onClick={() => onViewChange(option.key)}
                  aria-pressed={active}
                  className={cn(
                    'lb-segmented-item inline-flex cursor-default select-none items-center gap-1.5 px-2.5 py-1 text-xs font-medium',
                    active && 'lb-segmented-item-active',
                  )}
                >
                  <span>{option.label}</span>
                  {count !== undefined && count > 0 ? (
                    <span
                      aria-hidden
                      className="lb-tabular hidden text-[11px] leading-none min-[1320px]:inline"
                    >
                      {count}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>

        }
      />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-3">
          <h2 className="text-lg font-semibold tracking-tight">{taskViewLabel(view)} tasks</h2>
          <p className="lb-tabular text-xs text-muted-foreground">
            {formatTasksCountSummary(tasksState, visibleCount)}
          </p>
        </div>
        {projects.length > 0 ? (
          <div className="relative max-w-[40%]">
            <NativeSelect
              aria-label="Filter by project"
              value={projectFilter}
              onChange={(event) => onProjectFilterChange(event.target.value)}
              className="h-9 cursor-default truncate rounded-full py-0 pl-9 text-[13px]"
            >
              <option value={PROJECT_FILTER_ALL}>All projects</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))}
              <option value={PROJECT_FILTER_NONE}>No project</option>
            </NativeSelect>
            <ListFilter aria-hidden className="pointer-events-none absolute top-2.5 left-3 size-4" />
          </div>
        ) : null}
      </div>

      {view === 'stale' && visibleCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] px-3.5 py-2.5 text-xs backdrop-blur-sm">
          <span className="text-muted-foreground">
            <span className="tabular-nums font-mono font-medium text-foreground">{visibleCount}</span>{' '}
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
