import { useState, type ReactNode } from 'react'
import { XCircle } from 'lucide-react'
import type { Project } from '@local-brain/core'
import { getProjectColor } from '../lib/project-colors'
import { cn } from '../lib/utils'
import type { TaskRouteView } from '../routing/route'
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
  /** Currently selected task view pill. */
  view: TaskView
  /** Called when the user selects another view pill. */
  onViewChange: (view: TaskView) => void
  /** Currently selected project filter value (`PROJECT_FILTER_ALL`, `PROJECT_FILTER_NONE`, or a project ID). */
  projectFilter: string
  /** Called when the user picks a different project filter. */
  onProjectFilterChange: (projectFilter: string) => void
  /** Projects offered in the horizontal project filter bar. */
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
 * view tabs, horizontal scrollable project filter pills with color dots, count
 * summary, stale (>30d) callout banner, and bulk confirmation dialog.
 */
export function TasksTriageBar({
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
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="group"
            aria-label="Task views"
            className="lb-segmented-track inline-flex flex-wrap items-center"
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
                      className={cn(
                        'lb-tabular rounded-full border px-1.5 py-0.5 font-mono text-[10px] leading-none',
                        active
                          ? 'border-border/75 bg-secondary/80 text-foreground'
                          : 'border-transparent bg-background/50 text-muted-foreground',
                      )}
                    >
                      {count}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>

          <p className="lb-tabular select-none font-mono text-[11px] text-muted-foreground">
            {formatTasksCountSummary(tasksState, visibleCount)}
          </p>
        </div>

        {projects.length > 0 ? (
          <div
            role="group"
            aria-label="Filter by project"
            className="scrollbar-none flex items-center gap-1.5 overflow-x-auto py-0.5"
          >
            <button
              type="button"
              aria-pressed={projectFilter === PROJECT_FILTER_ALL}
              onClick={() => onProjectFilterChange(PROJECT_FILTER_ALL)}
              className={cn(
                'inline-flex h-7 shrink-0 cursor-default select-none items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.985]',
                projectFilter === PROJECT_FILTER_ALL
                  ? 'border-foreground/20 bg-foreground text-background shadow-2xs'
                  : 'border-border/75 bg-card/55 text-muted-foreground backdrop-blur-xs hover:bg-foreground/[0.06] hover:text-foreground',
              )}
            >
              All
            </button>

            {projects.map((project) => {
              const active = projectFilter === project.id
              const color = getProjectColor(project.name)
              return (
                <button
                  key={project.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onProjectFilterChange(project.id)}
                  className={cn(
                    'inline-flex h-7 shrink-0 cursor-default select-none items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.985]',
                    active
                      ? 'border-primary/35 bg-accent/80 text-accent-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
                      : 'border-border/75 bg-card/55 text-muted-foreground backdrop-blur-xs hover:bg-foreground/[0.06] hover:text-foreground',
                  )}
                >
                  <span aria-hidden className={cn('size-2 shrink-0 rounded-full', color.dot)} />
                  <span>{project.name}</span>
                </button>
              )
            })}

            <button
              type="button"
              aria-pressed={projectFilter === PROJECT_FILTER_NONE}
              onClick={() => onProjectFilterChange(PROJECT_FILTER_NONE)}
              className={cn(
                'inline-flex h-7 shrink-0 cursor-default select-none items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.985]',
                projectFilter === PROJECT_FILTER_NONE
                  ? 'border-primary/35 bg-accent/80 text-accent-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
                  : 'border-border/75 bg-card/55 text-muted-foreground backdrop-blur-xs hover:bg-foreground/[0.06] hover:text-foreground',
              )}
            >
              No project
            </button>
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
