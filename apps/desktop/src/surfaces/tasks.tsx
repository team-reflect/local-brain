import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import {
  isTaskStale,
  localDateString,
  type Project,
  type Task,
  type TaskAssignee,
  type TaskStatus,
} from '@local-brain/core'
import { Alert } from '../components/alert'
import { Button } from '../components/button'
import { EmptyState } from '../components/empty-state'
import { useInspector } from '../components/inspector-sheet'
import { Loading } from '../components/loading'
import { QueryError } from '../components/query-error'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  useTaskCompletionFeedback,
} from '../components/task-completion-feedback'
import { TaskCreateDialog } from '../components/task-create-dialog'
import { StaleTaskActions } from '../components/tasks/stale-task-actions'
import { TaskBucketSection } from '../components/tasks'
import {
  PROJECT_FILTER_ALL,
  PROJECT_FILTER_NONE,
  TasksTriageBar,
  taskViewLabel,
  TaskProjectFilter,
  type TaskView,
} from '../components/tasks-triage-bar'
import {
  useArchiveTask,
  useBulkArchiveStaleTasks,
  useProjects,
  useSetTaskStatus,
  useSnoozeTask,
  useTaskAssignees,
  useTasks,
} from '../lib/queries'
import { errorMessage } from '../lib/utils'
import type { TaskRouteView } from '../routing/route'
import {
  computeSnoozeDate,
  groupActiveTasks,
  isTerminalTaskStatus,
} from '../lib/task-utils'

const GROUP_TITLE: Record<Exclude<TaskView, 'active'>, string> = {
  waiting: 'Waiting on others',
  stale: 'Stale tasks',
  completed: 'Completed',
  all: 'All tasks',
}

const STALE_CANCEL_REASON = 'Cleared stale backlog (>30d)'
const SNOOZE_DAYS = 7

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

  const groups = activeBuckets
    ? [
        { title: 'Due soon', rows: activeBuckets.dueSoon },
        { title: 'Upcoming', rows: activeBuckets.upcoming },
        { title: 'No due date', rows: activeBuckets.noDueDate },
        { title: 'Overdue', rows: activeBuckets.overdue, overdue: true },
      ].filter(({ rows }) => rows.length > 0)
    : [{ title: view === 'active' ? 'Active tasks' : GROUP_TITLE[view], rows: visibleTasks }]

  const assignees = useTaskAssignees(visibleTasks.map((task) => task.id))
  const assigneesByTask = useMemo(() => {
    const map = new Map<string, TaskAssignee[]>()
    for (const person of assignees.data ?? []) {
      const matches = map.get(person.taskId)
      if (matches) matches.push(person)
      else map.set(person.taskId, [person])
    }
    return map
  }, [assignees.data])

  const filter = (
    <TaskProjectFilter
      projects={projectOptions}
      projectFilter={projectFilter}
      onProjectFilterChange={setProjectFilter}
    />
  )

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
    assigneesByTask,
    onOpenPerson: (id: string) => openInspector({ kind: 'person', id }),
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
      <TasksTriageBar
        onNewTask={() => setCreateOpen(true)}
        view={view}
        onViewChange={handleViewChange}
        viewCounts={viewCounts}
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
        <>
          <div className="flex justify-end">{filter}</div>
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
              ) : projectFilter !== PROJECT_FILTER_ALL ? (
                <Button size="sm" variant="ghost" onClick={() => setProjectFilter(PROJECT_FILTER_ALL)}>
                  Show all projects
                </Button>
              ) : view !== 'active' ? (
                <Button size="sm" variant="ghost" onClick={() => handleViewChange('active')}>
                  Show active tasks
                </Button>
              ) : undefined
            }
          />
        </>
      ) : (
        <div key={view} className="flex min-h-0 flex-1 flex-col gap-[22px] overflow-y-auto overscroll-contain px-1 pb-4">
          {tasks.isError ? (
            <QueryError title="Could not refresh tasks" error={tasks.error} onRetry={() => void tasks.refetch()} />
          ) : null}
          {groups.map(({ title, rows, overdue = false }, index) => (
            <TaskBucketSection
              key={title}
              title={title}
              overdue={overdue}
              headerAction={
                <>
                  {overdue && index > 0 ? (
                    <button
                      type="button"
                      onClick={() => handleViewChange('stale')}
                      className="ml-auto text-[13px] text-primary hover:underline"
                    >
                      Triage stale
                    </button>
                  ) : null}
                  {index === 0 ? filter : null}
                </>
              }
              tasks={rows}
              showStatusColumn={view === 'all'}
              dateColumnMode={view === 'stale' ? 'updated' : 'due'}
              {...sharedTableProps}
            >
              {view === 'stale' ? (
                <StaleTaskActions
                  visibleCount={visibleCount}
                  bulkCancelPending={bulkCancelStale.isPending}
                  onConfirmCancelStale={handleConfirmCancelStale}
                />
              ) : null}
            </TaskBucketSection>
          ))}
        </div>
      )}

      <TaskCreateDialog
        compact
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
