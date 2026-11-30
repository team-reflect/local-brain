import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Archive, CircleCheck, Clock, MoreHorizontal, Plus, XCircle } from 'lucide-react'
import { isTaskStale, type Project, type Task, type TaskStatus } from '@local-brain/core'
import { Alert } from '../components/alert'
import { StatusBadge } from '../components/badge'
import { Button } from '../components/button'
import { DataList, type Column } from '../components/data-list'
import { EmptyState } from '../components/empty-state'
import { PageHead } from '../components/page-head'
import { QueryError } from '../components/query-error'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
} from '../components/task-completion-feedback'
import { TaskCompletionControl } from '../components/task-completion-control'
import { TaskCreateDialog } from '../components/task-create-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu'
import { NativeSelect } from '../components/ui/native-select'
import { cn, errorMessage } from '../lib/utils'
import {
  useAllTaskAssignees,
  useArchiveTask,
  useBulkArchiveStaleTasks,
  useProjects,
  useSetTaskStatus,
  useTasks,
} from '../lib/queries'
import type { TaskRouteView } from '../routing/route'
import { useRouter } from '../routing/router'

const VIEWS = [
  { key: 'active', label: 'Active' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'stale', label: 'Stale (>30d)' },
  { key: 'completed', label: 'Completed' },
  { key: 'all', label: 'All' },
] as const

type TaskView = (typeof VIEWS)[number]['key']

const PROJECT_FILTER_ALL = '__all__'
const PROJECT_FILTER_NONE = '__none__'
const STALE_CANCEL_REASON = 'Cleared stale backlog (>30d)'

const INLINE_STATUS_ACTIONS: ReadonlyArray<{ status: TaskStatus; label: string }> = [
  { status: 'open', label: 'Mark open' },
  { status: 'in_progress', label: 'Mark in progress' },
  { status: 'waiting', label: 'Mark waiting' },
  { status: 'blocked', label: 'Mark blocked' },
  { status: 'cancelled', label: 'Cancel task' },
]

export function TasksSurface({ initialView }: { initialView?: TaskRouteView | undefined }): ReactNode {
  const [view, setView] = useState<TaskView>(initialView ?? 'active')
  const [projectFilter, setProjectFilter] = useState<string>(PROJECT_FILTER_ALL)
  const [createOpen, setCreateOpen] = useState(false)
  const [confirmStaleOpen, setConfirmStaleOpen] = useState(false)
  const { navigate } = useRouter()
  const tasks = useTasks()
  const projects = useProjects()
  const archive = useArchiveTask()
  const setStatus = useSetTaskStatus()
  const bulkCancelStale = useBulkArchiveStaleTasks()
  const assigneesQuery = useAllTaskAssignees()

  useEffect(() => {
    if (initialView) setView(initialView)
  }, [initialView])

  const allTasks = tasks.data ?? []
  const projectOptions = useMemo(
    () => selectableProjects(projects.data ?? [], allTasks),
    [projects.data, allTasks],
  )
  const visibleTasks = useMemo(
    () =>
      allTasks.filter(
        (task) => taskMatchesView(task, view) && taskMatchesProject(task, projectFilter),
      ),
    [allTasks, projectFilter, view],
  )

  const handleConfirmCancelStale = (): void => {
    const taskIds = visibleTasks.map((task) => task.id)
    if (taskIds.length === 0) {
      setConfirmStaleOpen(false)
      return
    }
    bulkCancelStale.mutate(
      { taskIds, reason: STALE_CANCEL_REASON },
      {
        onSuccess: () => setConfirmStaleOpen(false),
      },
    )
  }

  const columns: Column<Task>[] = [
    {
      key: 'done',
      header: '',
      className: 'w-9 pr-0',
      render: (task) => (
        <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
      ),
    },
    {
      key: 'title',
      header: 'Task',
      render: (task) => (
        <span
          className={cn(
            (task.status === 'done' || task.status === 'cancelled' || task.status === 'canceled') &&
              'text-muted-foreground line-through',
          )}
        >
          {task.title}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      className: 'w-28',
      render: (task) => <StatusBadge status={task.status} />,
    },
    {
      key: 'assignee',
      header: 'Assignee',
      className: 'w-32',
      render: (task) => {
        if (assigneesQuery.isPending && !assigneesQuery.data) {
          return <span className="text-muted-foreground" aria-label="Loading assignee">…</span>
        }
        if (assigneesQuery.isError && !assigneesQuery.data) {
          return <span className="text-muted-foreground">Unavailable</span>
        }
        const taskAssignees = assigneesQuery.data?.get(task.id) ?? []
        if (taskAssignees.length === 0) return <span className="text-muted-foreground">—</span>
        return (
          <span className="block max-w-32 truncate text-xs text-muted-foreground">
            {taskAssignees.map((assignee) => assignee.personName).join(', ')}
          </span>
        )
      },
    },
    {
      key: 'due',
      header: view === 'stale' ? 'Updated' : 'Due',
      className: 'w-28',
      render: (task) => (
        <span className="font-mono text-[11px] text-muted-foreground">
          {view === 'stale'
            ? task.updatedAt.slice(0, 10)
            : task.dueAt
              ? task.dueAt.slice(0, 10)
              : '—'}
        </span>
      ),
    },
    {
      key: 'actions',
      header: '',
      className: 'w-16 text-right',
      render: (task) => {
        const isTerminal = isTerminalTask(task)
        return (
          <div className="flex items-center justify-end gap-0.5" onClick={(event) => event.stopPropagation()}>
            {!isTerminal ? (
              <Button
                variant="ghost"
                size="sm"
                className="size-7 px-0 opacity-50 hover:opacity-100"
                aria-label={`Cancel ${task.title}`}
                title="Cancel task"
                disabled={setStatus.isPending}
                onClick={() => setStatus.mutate({ id: task.id, status: 'cancelled' })}
              >
                <XCircle aria-hidden className="size-3.5" />
              </Button>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="size-7 px-0 opacity-60 hover:opacity-100"
                  aria-label={`Actions for ${task.title}`}
                >
                  <MoreHorizontal aria-hidden className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                {INLINE_STATUS_ACTIONS.filter((action) => action.status !== task.status).map(
                  (action) => (
                    <DropdownMenuItem
                      key={action.status}
                      onSelect={() => setStatus.mutate({ id: task.id, status: action.status })}
                    >
                      {action.status === 'cancelled' ? (
                        <XCircle aria-hidden />
                      ) : action.status === 'waiting' || action.status === 'blocked' ? (
                        <Clock aria-hidden />
                      ) : (
                        <CircleCheck aria-hidden />
                      )}
                      {action.label}
                    </DropdownMenuItem>
                  ),
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => archive.mutate(task.id)}>
                  <Archive aria-hidden />
                  Archive task
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )
      },
    },
  ]

  return (
    <TaskCompletionFeedbackProvider>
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

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <p className="font-mono text-[11px] text-muted-foreground">
              {tasks.data
                ? `${visibleTasks.length} ${visibleTasks.length === 1 ? 'task' : 'tasks'}`
                : tasks.isError
                  ? 'Tasks unavailable'
                  : 'Loading tasks'}
            </p>
            <NativeSelect
              aria-label="Filter by project"
              value={projectFilter}
              onChange={(event) => setProjectFilter(event.target.value)}
              className="h-7 w-auto min-w-36 py-0 text-xs"
            >
              <option value={PROJECT_FILTER_ALL}>All projects</option>
              {projectOptions.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
              <option value={PROJECT_FILTER_NONE}>No project</option>
            </NativeSelect>
          </div>

          <div className="flex flex-wrap items-center gap-1" aria-label="Task views">
            {VIEWS.map((option) => (
              <button
                key={option.key}
                type="button"
                onClick={() => setView(option.key)}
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

        {view === 'stale' && visibleTasks.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary/40 px-3 py-2 text-xs">
            <span className="text-muted-foreground">
              <span className="font-mono font-medium text-foreground">{visibleTasks.length}</span>{' '}
              stale undated {visibleTasks.length === 1 ? 'task' : 'tasks'} with no updates in over
              30 days.
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={bulkCancelStale.isPending}
              onClick={() => setConfirmStaleOpen(true)}
            >
              <XCircle aria-hidden className="size-3.5" />
              Cancel all stale
            </Button>
          </div>
        ) : null}

        {archive.isError ? (
          <Alert variant="error">Could not archive task: {errorMessage(archive.error)}</Alert>
        ) : null}
        {setStatus.isError ? (
          <Alert variant="error">Could not update task status: {errorMessage(setStatus.error)}</Alert>
        ) : null}
        {bulkCancelStale.isError ? (
          <Alert variant="error">
            Could not cancel stale tasks: {errorMessage(bulkCancelStale.error)}
          </Alert>
        ) : null}
        {assigneesQuery.isError ? (
          <QueryError
            title="Could not load task assignees"
            error={assigneesQuery.error}
            onRetry={() => void assigneesQuery.refetch()}
          />
        ) : null}
        <TaskCompletionFeedback />

        <DataList
          rows={visibleTasks}
          columns={columns}
          rowKey={(task) => task.id}
          isLoading={tasks.isLoading}
          error={tasks.error}
          errorTitle="Could not load tasks"
          onRetry={() => void tasks.refetch()}
          onRowClick={(task) => navigate({ kind: 'task', id: task.id })}
          empty={(
            <EmptyState
              title={tasks.data?.length === 0 ? 'No tasks yet' : `No ${viewLabel(view).toLowerCase()} tasks`}
              hint={
                tasks.data?.length === 0
                  ? 'Create a task to start tracking the work.'
                  : projectFilter !== PROJECT_FILTER_ALL
                    ? 'Try another view or project filter.'
                    : 'Try another view.'
              }
              action={tasks.data?.length === 0 ? (
                <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus aria-hidden className="size-3.5" />
                  New task
                </Button>
              ) : undefined}
            />
          )}
          className="flex-1"
        />

        <TaskCreateDialog
          open={createOpen}
          onClose={() => setCreateOpen(false)}
          onCreated={(id) => navigate({ kind: 'task', id })}
        />

        <Dialog open={confirmStaleOpen} onOpenChange={setConfirmStaleOpen}>
          <DialogContent className="max-w-md p-5" placement="center">
            <DialogTitle>Cancel stale tasks</DialogTitle>
            <DialogDescription className="mt-1.5 leading-5">
              Mark {visibleTasks.length} stale undated{' '}
              {visibleTasks.length === 1 ? 'task' : 'tasks'} (no due date and unchanged for over 30
              days) as cancelled? Cancelled tasks stay searchable in the All view.
            </DialogDescription>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={bulkCancelStale.isPending}
                onClick={() => setConfirmStaleOpen(false)}
              >
                Keep tasks
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={bulkCancelStale.isPending}
                onClick={handleConfirmCancelStale}
              >
                {bulkCancelStale.isPending
                  ? 'Cancelling…'
                  : `Cancel ${visibleTasks.length} stale ${visibleTasks.length === 1 ? 'task' : 'tasks'}`}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </TaskCompletionFeedbackProvider>
  )
}

function isTerminalTask(task: Task): boolean {
  return task.status === 'done' || task.status === 'cancelled' || task.status === 'canceled'
}

function taskMatchesView(task: Task, view: TaskView): boolean {
  switch (view) {
    case 'active':
      return !isTerminalTask(task)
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
  const referencedIds = new Set(
    tasks.map((task) => task.projectId).filter((id): id is string => id !== null),
  )
  return projects
    .filter((project) => {
      const status = project.status.toLowerCase()
      const isActive = status !== 'completed' && status !== 'archived' && status !== 'cancelled'
      return isActive || referencedIds.has(project.id)
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

function viewLabel(view: TaskView): string {
  return VIEWS.find((option) => option.key === view)?.label ?? view
}
