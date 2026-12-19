import type { ReactNode } from 'react'
import { ListFilter } from 'lucide-react'
import type { Project } from '@local-brain/core'
import { NativeSelect } from './ui/native-select'
import { SegmentedTrack } from './segmented-track'
import { cn } from '../lib/utils'
import type { TaskRouteView } from '../routing/route'
import { WorkspaceToolbar } from './workspace-toolbar'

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

/** Props for {@link TasksTriageBar}. */
export interface TasksTriageBarProps {
  onNewTask: () => void
  /** Currently selected task view pill. */
  view: TaskView
  /** Called when the user selects another view pill. */
  onViewChange: (view: TaskView) => void
  /** Optional counts per view for subtle tab pills. */
  viewCounts?: Partial<Record<TaskView, number>>
}

/** Task views and quick entry live in the shared window toolbar. */
export function TasksTriageBar({
  onNewTask,
  view,
  onViewChange,
  viewCounts,
}: TasksTriageBarProps): ReactNode {
  return (
    <WorkspaceToolbar
      title="Tasks"
      onAdd={onNewTask}
      controls={
        <SegmentedTrack label="Task views">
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
                <span>
                  {option.key === 'stale' ? (
                    <>
                      Stale<span className="sr-only"> (&gt;30d)</span>
                    </>
                  ) : (
                    option.label
                  )}
                </span>
                {option.key !== 'all' && count !== undefined && count > 0 ? (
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
        </SegmentedTrack>
      }
    />
  )
}

/** Project filter shared by the first visible group and empty states. */
export function TaskProjectFilter({
  projects,
  projectFilter,
  onProjectFilterChange,
}: {
  projects: readonly Project[]
  projectFilter: string
  onProjectFilterChange: (value: string) => void
}): ReactNode {
  if (!projects.length) return null
  return (
    <div className="relative max-w-[45%]">
      <NativeSelect
        aria-label="Filter by project"
        value={projectFilter}
        onChange={(event) => onProjectFilterChange(event.target.value)}
        className="h-7 cursor-default border-transparent bg-secondary shadow-none truncate rounded-lg py-0 pl-7 text-xs"
      >
        <option value={PROJECT_FILTER_ALL}>All projects</option>
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
        <option value={PROJECT_FILTER_NONE}>No project</option>
      </NativeSelect>
      <ListFilter aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
    </div>
  )
}
