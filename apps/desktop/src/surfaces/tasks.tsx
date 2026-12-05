import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import {
  isTaskStale,
  localDateString,
  type Project,
  type Task,
  type TaskStatus,
} from '@local-brain/core'
import { Alert } from '../components/alert'
import { Button } from '../components/button'
import { EmptyState } from '../components/empty-state'
import { useInspector } from '../components/inspector-sheet'
import { Loading } from '../components/loading'
import { PageHead } from '../components/page-head'
import { QueryError } from '../components/query-error'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  usePinnedCompletingOrder,
  useTaskCompletionFeedback,
} from '../components/task-completion-feedback'
import { TaskCreateDialog } from '../components/task-create-dialog'
import { TaskBucketSection, TaskRowsTable } from '../components/tasks'
import {
  PROJECT_FILTER_ALL,
  PROJECT_FILTER_NONE,
  TasksTriageBar,
  taskViewLabel,
  type TasksSummaryState,
  type TaskView,
} from '../components/tasks-triage-bar'
import {
  useArchiveTask,
  useBulkArchiveStaleTasks,
  useProjects,
  useSetTaskStatus,
  useSnoozeTask,
  useTasks,
} from '../lib/queries'
import { errorMessage } from '../lib/utils'
import type { TaskRouteView } from '../routing/route'
import {
  computeSnoozeDate,
  groupActiveTasks,
  isTerminalTaskStatus,
} from '../lib/task-utils'

const STALE_CANCEL_REASON = 'Cleared stale backlog (>30d)'
const SNOOZE_DAYS = 7
const EMPTY_TASKS: readonly Task[] = []

/** The Tasks surface: high-signal triage, smart active bucketing, and slide-over inspection. */
export function TasksSurface({ initialView }: { initialView?: TaskRouteView | undefined }): ReactNode {
  return (
    <TaskCompletionFeedbackProvider>
      <TasksSurfaceContent initialView={initialView} />
    </TaskCompletionFeedbackProvider>
  )
}

function TasksSurfaceContent({ initialView }: { initialView?: TaskRouteView | undefined }): ReactNode {
  const [view, setView] = useState<TaskView>(initialView ?? 'active')
  const [projectFilter, setProjectFilter] = useState<string>(PROJECT_FILTER_ALL)
  const [createOpen, setCreateOpen] = useState(false)
  const [overdueExpanded, setOverdueExpanded] = useState(true)
  const { openInspector } = useInspector()
  const feedback = useTaskCompletionFeedback()
  const completingIds = feedback?.completingIds
  const completingSnapshots = feedback?.completingSnapshots
  const clearAllCompleting = feedback?.clearAllCompleting
  const isExitingView = view === 'active' || view === 'waiting' || view === 'stale'

  const today = localDateString()
  const tasks = useTasks()
  const projects = useProjects()
  const archive = useArchiveTask()
  const setStatus = useSetTaskStatus()
  const snoozeTask = useSnoozeTask()
  const bulkCancelStale = useBulkArchiveStaleTasks()

  useEffect(() => {
    if (initialView) setView(initialView)
  }, [initialView])

  useEffect(() => {
    clearAllCompleting?.()
  }, [clearAllCompleting, view])

  const allTasks = tasks.data ?? []

  const projectNamesById = useMemo(() => {
    const map = new Map<string, string>()
    for (const project of projects.data ?? []) map.set(project.id, project.name)
    return map
  }, [projects.data])

  const projectOptions = useMemo(
    () => selectableProjects(projects.data ?? [], allTasks),
    [projects.data, allTasks],
  )

  const projectFilteredTasks = useMemo(
    () => allTasks.filter((task) => taskMatchesProject(task, projectFilter)),
    [allTasks, projectFilter],
  )

  const viewCounts = useMemo<Partial<Record<TaskView, number>>>(() => {
    let active = 0
    let waiting = 0
    let stale = 0
    let completed = 0
    for (const task of projectFilteredTasks) {
      if (!isTerminalTaskStatus(task.status)) active += 1
      if (task.status === 'waiting' || task.status === 'blocked') waiting += 1
      if (isTaskStale(task)) stale += 1
      if (task.status === 'done') completed += 1
    }
    return { active, waiting, stale, completed }
  }, [projectFilteredTasks])

  const visibleTasks = useMemo(
    () =>
      projectFilteredTasks.filter(
        (task) =>
          taskMatchesView(task, view) ||
          (isExitingView && Boolean(completingIds?.has(task.id))),
      ),
    [completingIds, isExitingView, projectFilteredTasks, view],
  )

  const visibleCount = useMemo(
    () =>
      isExitingView && completingIds && completingIds.size > 0
        ? visibleTasks.filter((task) => !completingIds.has(task.id)).length
        : visibleTasks.length,
    [completingIds, isExitingView, visibleTasks],
  )

  const activeBuckets = useMemo(
    () => (view === 'active' ? groupActiveTasks(visibleTasks, today, completingSnapshots) : null),
    [completingSnapshots, today, view, visibleTasks],
  )

  const pinScope = `${view}:${projectFilter}`
  const pinnedDueSoon = usePinnedCompletingOrder(
    activeBuckets?.dueSoon ?? EMPTY_TASKS,
    completingIds,
    pinScope,
  )
  const pinnedUpcoming = usePinnedCompletingOrder(
    activeBuckets?.upcoming ?? EMPTY_TASKS,
    completingIds,
    pinScope,
  )
  const pinnedNoDueDate = usePinnedCompletingOrder(
    activeBuckets?.noDueDate ?? EMPTY_TASKS,
    completingIds,
    pinScope,
  )
  const pinnedOverdue = usePinnedCompletingOrder(
    activeBuckets?.overdue ?? EMPTY_TASKS,
    completingIds,
    pinScope,
  )
  const pinnedVisibleTasks = usePinnedCompletingOrder(visibleTasks, completingIds, pinScope)

  const overdueCount =
    activeBuckets && completingIds && completingIds.size > 0
      ? activeBuckets.overdue.filter((task) => !completingIds.has(task.id)).length
      : (activeBuckets?.overdue.length ?? 0)

  const tasksState: TasksSummaryState = tasks.data
    ? 'ready'
    : tasks.isError
      ? 'error'
      : 'loading'

  const handleViewChange = (nextView: TaskView): void => {
    clearAllCompleting?.()
    setView(nextView)
  }

  const handleConfirmCancelStale = (onSuccess: () => void): void => {
    const taskIds = visibleTasks
      .filter((task) => taskMatchesView(task, view))
      .map((task) => task.id)
    if (taskIds.length === 0) {
      onSuccess()
      return
    }
    bulkCancelStale.mutate({ taskIds, reason: STALE_CANCEL_REASON }, { onSuccess })
  }

  const sharedTableProps = {
    today,
    projectNamesById,
    completingIds,
    completingSnapshots,
    exitOnComplete: isExitingView,
    actionPending: setStatus.isPending || snoozeTask.isPending,
    onOpenTask: (task: Task) => openInspector({ kind: 'task', id: task.id }),
    onSnooze: (task: Task) =>
      snoozeTask.mutate({ id: task.id, dueAt: computeSnoozeDate(task.dueAt, today, SNOOZE_DAYS) }),
    onSetStatus: (id: string, status: TaskStatus) => setStatus.mutate({ id, status }),
    onArchive: (id: string) => archive.mutate(id),
  }

  return (
    <div className="mx-auto flex h-full min-h-0 max-w-5xl flex-col gap-4">
      <PageHead
        eyebrow="Workspace"
        title="Tasks"
        actions={(
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus aria-hidden className="size-3.5" />
            New task
          </Button>
        )}
      />

      <TasksTriageBar
        view={view}
        onViewChange={handleViewChange}
        projectFilter={projectFilter}
        onProjectFilterChange={setProjectFilter}
        projects={projectOptions}
        viewCounts={viewCounts}
        visibleCount={visibleCount}
        tasksState={tasksState}
        bulkCancelPending={bulkCancelStale.isPending}
        onConfirmCancelStale={handleConfirmCancelStale}
      />

      {archive.isError ? <Alert variant="error">Could not archive task: {errorMessage(archive.error)}</Alert> : null}
      {setStatus.isError ? <Alert variant="error">Could not update task status: {errorMessage(setStatus.error)}</Alert> : null}
      {snoozeTask.isError ? <Alert variant="error">Could not snooze task: {errorMessage(snoozeTask.error)}</Alert> : null}
      {bulkCancelStale.isError ? (
        <Alert variant="error">Could not cancel stale tasks: {errorMessage(bulkCancelStale.error)}</Alert>
      ) : null}
      <TaskCompletionFeedback />

      {tasks.isLoading ? (
        <Loading className="px-1 py-6" />
      ) : tasks.isError && visibleTasks.length === 0 ? (
        <QueryError title="Could not load tasks" error={tasks.error} onRetry={() => void tasks.refetch()} />
      ) : visibleTasks.length === 0 ? (
        <EmptyState
          title={tasks.data?.length === 0 ? 'No tasks yet' : `No ${taskViewLabel(view).toLowerCase()} tasks`}
          hint={
            tasks.data?.length === 0
              ? 'Create a task to start tracking the work.'
              : projectFilter !== PROJECT_FILTER_ALL
                ? 'Try another view or project filter.'
                : 'Try another view.'
          }
          action={
            tasks.data?.length === 0 ? (
              <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                <Plus aria-hidden className="size-3.5" />
                New task
              </Button>
            ) : undefined
          }
        />
      ) : view === 'active' && activeBuckets ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pb-4">
          {tasks.isError ? (
            <QueryError title="Could not refresh tasks" error={tasks.error} onRetry={() => void tasks.refetch()} />
          ) : null}
          {pinnedDueSoon.length > 0 ? (
            <TaskBucketSection title="Due Soon & This Week" tasks={pinnedDueSoon} showStatusColumn={false} dateColumnMode="due" {...sharedTableProps} />
          ) : null}
          {pinnedUpcoming.length > 0 ? (
            <TaskBucketSection title="Upcoming" tasks={pinnedUpcoming} showStatusColumn={false} dateColumnMode="due" {...sharedTableProps} />
          ) : null}
          {pinnedNoDueDate.length > 0 ? (
            <TaskBucketSection title="No Due Date" tasks={pinnedNoDueDate} showStatusColumn={false} dateColumnMode="due" {...sharedTableProps} />
          ) : null}
          {pinnedOverdue.length > 0 ? (
            <TaskBucketSection
              title={`Overdue Backlog (${overdueCount})`}
              tone="danger"
              collapsible
              expanded={overdueExpanded}
              onToggleExpanded={() => setOverdueExpanded((prev) => !prev)}
              headerAction={(
                <button
                  type="button"
                  onClick={() => handleViewChange('stale')}
                  className="rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                >
                  Triage stale
                </button>
              )}
              tasks={pinnedOverdue}
              showStatusColumn={false}
              dateColumnMode="due"
              {...sharedTableProps}
            />
          ) : null}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card">
          {tasks.isError ? (
            <QueryError title="Could not refresh tasks" error={tasks.error} onRetry={() => void tasks.refetch()} className="m-2 shrink-0" />
          ) : null}
          <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
            <TaskRowsTable
              tasks={pinnedVisibleTasks}
              showStatusColumn={view === 'all'}
              dateColumnMode={view === 'stale' ? 'updated' : 'due'}
              {...sharedTableProps}
            />
          </div>
        </div>
      )}

      <TaskCreateDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(id) => openInspector({ kind: 'task', id })}
      />
    </div>
  )
}

function taskMatchesView(task: Task, view: TaskView): boolean {
  switch (view) {
    case 'active':
      return !isTerminalTaskStatus(task.status)
    case 'waiting':
      return task.status === 'waiting' || task.status === 'blocked'
    case 'stale':
      return isTaskStale(task)
    case 'completed':
      return task.status === 'done'
    case 'all':
      return true
  }
}

function taskMatchesProject(task: Task, projectFilter: string): boolean {
  if (projectFilter === PROJECT_FILTER_ALL) return true
  if (projectFilter === PROJECT_FILTER_NONE) return task.projectId === null
  return task.projectId === projectFilter
}

function selectableProjects(projects: readonly Project[], tasks: readonly Task[]): Project[] {
  const referencedIds = new Set(tasks.map((task) => task.projectId).filter((id): id is string => id !== null))
  return projects
    .filter((project) => {
      const status = project.status.toLowerCase()
      const isActive = status !== 'completed' && status !== 'archived' && status !== 'cancelled'
      return isActive || referencedIds.has(project.id)
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}
