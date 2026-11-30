import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Building2, Calendar, ChevronDown, ChevronRight, FileText, MessageSquare, Plus, Sparkles, X,
} from 'lucide-react'
import {
  localDateString, type LinkedRecord, type LinkedTask, type Memory, type Project,
} from '@local-brain/core'
import { Badge, StatusBadge } from '../../components/badge'
import { Button } from '../../components/button'
import { DetailFields, InitialsAvatar, type DetailField } from '../../components/detail-fields'
import { EmptyState } from '../../components/empty-state'
import { useInspector } from '../../components/inspector-sheet'
import { Loading } from '../../components/loading'
import { QueryError } from '../../components/query-error'
import { TaskCompletionControl } from '../../components/task-completion-control'
import { TaskCreateDialog } from '../../components/task-create-dialog'
import { getProjectColor } from '../../lib/project-colors'
import {
  useArchiveMemory, useMemoriesForRecord, useProject, useProjectLinks, useUnlinkFrom, useUnlinkMemory,
} from '../../lib/queries'
import { cn } from '../../lib/utils'

const COMPLETED_STATUSES = new Set(['done', 'completed', 'cancelled'])
const WAITING_STATUSES = new Set(['waiting', 'blocked'])
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const UNLINK_BTN =
  'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:text-destructive focus:opacity-100 group-hover:opacity-100'

const isCompleted = (task: Pick<LinkedTask, 'status'>): boolean => COMPLETED_STATUSES.has(task.status.toLowerCase())
const isWaiting = (task: Pick<LinkedTask, 'status'>): boolean => WAITING_STATUSES.has(task.status.toLowerCase())

function isFutureTimestamp(value: string | null, now: Date): boolean {
  if (!value) return false
  const trimmed = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed > localDateString(now)
  const ts = Date.parse(trimmed)
  return !Number.isNaN(ts) && ts > now.getTime()
}

function formatShortDate(value: string, now: Date): string {
  const dateOnly = value.slice(0, 10)
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOnly)
  if (!match) return dateOnly
  const month = MONTHS[Number(match[2]) - 1]
  const day = Number(match[3])
  if (!month || Number.isNaN(day)) return dateOnly
  return Number(match[1]) === now.getFullYear() ? `${month} ${day}` : `${month} ${day}, ${match[1]}`
}

function formatMemoryKind(kind: string): string {
  return kind.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase())
}

function sortActiveTasks(tasks: readonly LinkedTask[], today: string): LinkedTask[] {
  const rank = (task: LinkedTask): number => {
    const due = task.dueAt?.slice(0, 10) ?? null
    if (due !== null && due < today) return 0
    if (due !== null) return 1
    return isWaiting(task) ? 3 : 2
  }
  return [...tasks].sort((a, b) => {
    const doneDiff = Number(isCompleted(a)) - Number(isCompleted(b))
    if (doneDiff !== 0) return doneDiff
    const rankDiff = rank(a) - rank(b)
    if (rankDiff !== 0) return rankDiff
    const aDue = a.dueAt?.slice(0, 10) ?? null
    const bDue = b.dueAt?.slice(0, 10) ?? null
    if (aDue && bDue && aDue !== bDue) return aDue.localeCompare(bDue)
    const waitDiff = Number(isWaiting(a)) - Number(isWaiting(b))
    if (waitDiff !== 0) return waitDiff
    const aSched = a.scheduledFor?.slice(0, 10) ?? null
    const bSched = b.scheduledFor?.slice(0, 10) ?? null
    if (aSched !== bSched) return aSched ? (bSched ? aSched.localeCompare(bSched) : -1) : 1
    const prioDiff = (b.priority ?? -1) - (a.priority ?? -1)
    return prioDiff !== 0 ? prioDiff : a.title.localeCompare(b.title)
  })
}

/** Action-first 2-column Project Detail workspace (adapts to single-column inside InspectorSheet). */
export function ProjectDetail({ id }: { id: string }): ReactNode {
  const project = useProject(id)
  const links = useProjectLinks(id)
  const memories = useMemoriesForRecord('project', id)
  const onUnlink = useUnlinkFrom({ kind: 'project', id })
  const { target: inspectorTarget, openInspector } = useInspector()
  const [completedOpen, setCompletedOpen] = useState(false)
  const [taskCreateOpen, setTaskCreateOpen] = useState(false)

  // Keep tasks checked off during this visit visible for instant undo/reopen.
  const sessionActiveRef = useRef<{ projectId: string; ids: Set<string> }>({ projectId: id, ids: new Set() })
  if (sessionActiveRef.current.projectId !== id) {
    sessionActiveRef.current = { projectId: id, ids: new Set() }
  }
  for (const task of links.data?.tasks ?? []) {
    if (!isCompleted(task)) sessionActiveRef.current.ids.add(task.id)
  }

  useEffect(() => {
    setCompletedOpen(false)
    setTaskCreateOpen(false)
  }, [id])

  const inInspector = inspectorTarget?.kind === 'project' && inspectorTarget.id === id
  const now = useMemo(() => new Date(), [])
  const today = localDateString(now)

  const { activeTasks, completedTasks, pastInteractions } = useMemo(() => {
    const active: LinkedTask[] = []
    const completed: LinkedTask[] = []
    for (const task of links.data?.tasks ?? []) {
      if (isCompleted(task) && !sessionActiveRef.current.ids.has(task.id)) completed.push(task)
      else active.push(task)
    }
    return {
      activeTasks: sortActiveTasks(active, today),
      completedTasks: completed,
      pastInteractions: (links.data?.interactions ?? []).filter((item) => !isFutureTimestamp(item.subtitle, now)),
    }
  }, [links.data?.interactions, links.data?.tasks, now, today])

  if (project.isLoading && project.data == null) return <Loading />
  if (project.isError && project.data == null) {
    return <QueryError title="Could not load this project" error={project.error} onRetry={() => void project.refetch()} />
  }
  if (project.data == null) return <EmptyState title="Project not found" />

  const p = project.data
  const people = links.data?.people ?? []
  const organizations = links.data?.organizations ?? []
  const documents = links.data?.documents ?? []
  const projectMemories = memories.data ?? []
  const hasRightRail = people.length + organizations.length + documents.length + projectMemories.length > 0

  return (
    <div className="@container mx-auto flex w-full max-w-5xl flex-col gap-6 pb-8">
      {project.isError ? <QueryError title="Could not refresh this project" error={project.error} onRetry={() => void project.refetch()} /> : null}
      <ProjectHeader project={p} onAddTask={() => setTaskCreateOpen(true)} />
      <div
        data-layout={inInspector ? 'inspector' : 'page'}
        className={cn(
          'grid grid-cols-1 gap-6',
          !inInspector && hasRightRail && '@3xl:grid-cols-[minmax(0,1.55fr)_minmax(280px,1fr)] lg:grid-cols-[minmax(0,1.55fr)_minmax(280px,1fr)]',
        )}
      >
        <div className="flex min-w-0 flex-col gap-6">
          <ActiveTasksCard
            tasks={activeTasks}
            today={today}
            now={now}
            onAddTask={() => setTaskCreateOpen(true)}
            onOpenTask={(taskId) => openInspector({ kind: 'task', id: taskId })}
            onUnlink={onUnlink}
          />
          {p.notes ? (
            <section aria-label="Notes" className="lb-card-elevated rounded-xl p-4">
              <h2 className="text-xs font-semibold tracking-tight text-foreground">Notes</h2>
              <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-foreground">{p.notes}</p>
            </section>
          ) : null}
          {pastInteractions.length > 0 ? (
            <SectionCard
              ariaLabel="Recent activity"
              title="Recent activity"
              icon={<MessageSquare aria-hidden className="size-3.5 text-muted-foreground" />}
              count={pastInteractions.length}
            >
              <ul className="divide-y divide-border/60 p-1.5">
                {pastInteractions.map((item) => (
                  <LinkedRow
                    key={item.id}
                    record={item}
                    onOpen={() => openInspector({ kind: 'interaction', id: item.id })}
                    onUnlink={onUnlink}
                    trailing={
                      item.subtitle ? (
                        <span className="shrink-0 font-mono text-[11px] lb-tabular text-muted-foreground">
                          {formatShortDate(item.subtitle, now)}
                        </span>
                      ) : null
                    }
                  />
                ))}
              </ul>
            </SectionCard>
          ) : null}
          {completedTasks.length > 0 ? (
            <CompletedTasksDisclosure
              tasks={completedTasks}
              open={completedOpen}
              onToggle={() => setCompletedOpen((current) => !current)}
              onOpenTask={(taskId) => openInspector({ kind: 'task', id: taskId })}
              onUnlink={onUnlink}
            />
          ) : null}
        </div>

        {hasRightRail ? (
          <aside aria-label="Project context" className="flex min-w-0 flex-col gap-5">
            {people.length > 0 || organizations.length > 0 ? (
              <SectionCard ariaLabel="Key people and organizations" title="Key people & organizations">
                <div className="flex flex-col divide-y divide-border/60 p-1.5">
                  {people.length > 0 ? (
                    <EntityList
                      label="People"
                      kind="person"
                      records={people}
                      onOpen={(recordId) => openInspector({ kind: 'person', id: recordId })}
                      onUnlink={onUnlink}
                    />
                  ) : null}
                  {organizations.length > 0 ? (
                    <EntityList
                      label="Organizations"
                      kind="organization"
                      records={organizations}
                      onOpen={(recordId) => openInspector({ kind: 'organization', id: recordId })}
                      onUnlink={onUnlink}
                    />
                  ) : null}
                </div>
              </SectionCard>
            ) : null}
            {documents.length > 0 ? (
              <SectionCard
                ariaLabel="Documents"
                title="Documents"
                icon={<FileText aria-hidden className="size-3.5 text-muted-foreground" />}
                count={documents.length}
              >
                <ul className="divide-y divide-border/60 p-1.5">
                  {documents.map((doc) => (
                    <LinkedRow
                      key={doc.id}
                      record={doc}
                      onOpen={() => openInspector({ kind: 'document', id: doc.id })}
                      onUnlink={onUnlink}
                      trailing={doc.subtitle ? <Badge>{doc.subtitle}</Badge> : null}
                    />
                  ))}
                </ul>
              </SectionCard>
            ) : null}
            {projectMemories.length > 0 ? (
              <RememberedFactsCard memories={projectMemories} projectId={id} />
            ) : null}
          </aside>
        ) : null}
      </div>

      <TaskCreateDialog
        open={taskCreateOpen}
        onClose={() => setTaskCreateOpen(false)}
        defaultProjectId={id}
        onCreated={(taskId) => openInspector({ kind: 'task', id: taskId })}
      />
    </div>
  )
}

function SectionCard({
  ariaLabel, title, icon, count, action, children,
}: {
  ariaLabel: string; title: string; icon?: ReactNode; count?: number; action?: ReactNode; children: ReactNode
}): ReactNode {
  return (
    <section aria-label={ariaLabel} className="lb-card-elevated rounded-xl">
      <div className="flex items-center justify-between gap-2 border-b border-border/80 px-4 py-3">
        <div className="flex items-center gap-2">
          {icon}
          <h2 className="text-[13px] font-semibold tracking-tight text-foreground">{title}</h2>
          {count !== undefined ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-[11px] lb-tabular text-muted-foreground">
              {count}
            </span>
          ) : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

function UnlinkButton({ record, onUnlink }: { record: LinkedRecord; onUnlink: (r: LinkedRecord) => void }): ReactNode {
  return (
    <button type="button" onClick={() => onUnlink(record)} aria-label={`Unlink ${record.title}`} title="Unlink" className={UNLINK_BTN}>
      <X aria-hidden className="size-3.5" />
    </button>
  )
}

function LinkedRow({
  record, onOpen, onUnlink, trailing,
}: {
  record: LinkedRecord; onOpen: () => void; onUnlink: (r: LinkedRecord) => void; trailing?: ReactNode
}): ReactNode {
  return (
    <li className="group flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-secondary/60">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center justify-between gap-3 py-1 text-left text-sm">
        <span className="truncate text-foreground">{record.title}</span>
        {trailing}
      </button>
      <UnlinkButton record={record} onUnlink={onUnlink} />
    </li>
  )
}

function ProjectHeader({ project, onAddTask }: { project: Project; onAddTask: () => void }): ReactNode {
  const color = getProjectColor(project.name)
  const metaEntries: Array<{ label: string; value: string | null }> = [
    { label: 'Kind', value: project.kind },
    { label: 'Started', value: project.startedOn },
    { label: 'Target', value: project.targetDate },
    { label: 'Completed', value: project.completedOn },
  ]
  const populated = metaEntries.filter((entry): entry is { label: string; value: string } => Boolean(entry.value))
  const emptyFields: DetailField[] = metaEntries.filter((e) => !e.value).map((e) => ({ label: e.label, value: null }))

  return (
    <header className="flex flex-col gap-2.5 border-b border-border/80 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden className={cn('size-3 shrink-0 rounded-full', color.dot)} />
          <h1 className="truncate text-xl font-semibold tracking-tight text-foreground">{project.name}</h1>
          <StatusBadge status={project.status} />
        </div>
        <Button size="sm" variant="primary" onClick={onAddTask}>
          <Plus aria-hidden className="size-3.5" />
          Add task
        </Button>
      </div>
      {project.summary ? <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">{project.summary}</p> : null}
      {populated.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {populated.map((chip) => (
            <span
              key={chip.label}
              className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-secondary/50 px-2 py-0.5 font-mono text-[11px] lb-tabular text-muted-foreground"
            >
              <span>{chip.label}</span>
              <span className="font-medium text-foreground">{chip.value}</span>
            </span>
          ))}
        </div>
      ) : null}
      {emptyFields.length > 0 ? (
        <DetailFields fields={emptyFields} hideEmpty emptyToggleLabel="Project details" className="pt-0.5" />
      ) : null}
    </header>
  )
}

function ActiveTasksCard({
  tasks, today, now, onAddTask, onOpenTask, onUnlink,
}: {
  tasks: readonly LinkedTask[]; today: string; now: Date; onAddTask: () => void; onOpenTask: (id: string) => void; onUnlink: (r: LinkedRecord) => void
}): ReactNode {
  const openCount = tasks.filter((task) => !isCompleted(task)).length
  return (
    <SectionCard
      ariaLabel="Active tasks"
      title="Active & waiting tasks"
      count={openCount}
      action={(
        <button type="button" onClick={onAddTask} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground">
          <Plus aria-hidden className="size-3.5" />
          New task
        </button>
      )}
    >
      {tasks.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-muted-foreground">No open or waiting tasks for this project.</div>
      ) : (
        <ul className="divide-y divide-border/60 p-1.5">
          {tasks.map((task) => {
            const completed = isCompleted(task)
            const dueDate = task.dueAt?.slice(0, 10) ?? null
            const scheduledDate = task.scheduledFor?.slice(0, 10) ?? null
            const overdue = dueDate !== null && dueDate < today && !completed
            return (
              <li key={task.id} className="group flex min-h-9 items-center gap-2 rounded-lg px-2.5 py-1 transition-colors hover:bg-secondary/60">
                <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
                <button type="button" onClick={() => onOpenTask(task.id)} className="flex min-w-0 flex-1 items-center justify-between gap-3 py-1 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
                  <span className={cn('truncate text-foreground', completed && 'text-muted-foreground line-through')}>{task.title}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    {dueDate ? (
                      <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] lb-tabular', overdue ? 'bg-destructive/12 font-medium text-destructive' : 'bg-secondary/80 text-muted-foreground')}>
                        <Calendar aria-hidden className="size-3" />
                        {overdue ? 'Overdue ' : ''}{formatShortDate(dueDate, now)}
                      </span>
                    ) : scheduledDate ? (
                      <span className="font-mono text-[11px] lb-tabular text-muted-foreground">{formatShortDate(scheduledDate, now)}</span>
                    ) : null}
                    {task.status.toLowerCase() !== 'open' && !completed ? <StatusBadge status={task.status} /> : null}
                  </span>
                </button>
                <UnlinkButton record={task} onUnlink={onUnlink} />
              </li>
            )
          })}
        </ul>
      )}
    </SectionCard>
  )
}

function CompletedTasksDisclosure({
  tasks, open, onToggle, onOpenTask, onUnlink,
}: {
  tasks: readonly LinkedTask[]; open: boolean; onToggle: () => void; onOpenTask: (id: string) => void; onUnlink: (r: LinkedRecord) => void
}): ReactNode {
  return (
    <section aria-label="Completed tasks" className="rounded-xl border border-border/80 bg-card/60">
      <button type="button" aria-expanded={open} onClick={onToggle} className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
        <span className="inline-flex items-center gap-1.5">
          {open ? <ChevronDown aria-hidden className="size-3.5" /> : <ChevronRight aria-hidden className="size-3.5" />}
          <span>Completed tasks</span>
        </span>
        <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-[11px] lb-tabular text-muted-foreground">{tasks.length}</span>
      </button>
      {open ? (
        <ul className="divide-y divide-border/60 border-t border-border/70 p-1.5">
          {tasks.map((task) => (
            <li key={task.id} className="group flex min-h-8 items-center gap-2 rounded-lg px-2.5 py-0.5 transition-colors hover:bg-secondary/60">
              <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
              <button type="button" onClick={() => onOpenTask(task.id)} className="flex min-w-0 flex-1 items-center py-1 text-left text-sm">
                <span className="truncate text-muted-foreground line-through">{task.title}</span>
              </button>
              <UnlinkButton record={task} onUnlink={onUnlink} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

function EntityList({
  label, kind, records, onOpen, onUnlink,
}: {
  label: string; kind: 'person' | 'organization'; records: readonly LinkedRecord[]; onOpen: (id: string) => void; onUnlink: (r: LinkedRecord) => void
}): ReactNode {
  return (
    <ul aria-label={label} className="flex flex-col gap-0.5 py-1">
      {records.map((record) => (
        <li key={record.id} className="group flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-secondary/60">
          <button type="button" onClick={() => onOpen(record.id)} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
            <InitialsAvatar name={record.title} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <span className="truncate">{record.title}</span>
                {kind === 'organization' ? <Building2 aria-hidden className="size-3 shrink-0 text-muted-foreground" /> : null}
              </span>
              {record.subtitle ? <span className="block truncate text-[11px] text-muted-foreground">{record.subtitle}</span> : null}
            </span>
          </button>
          <UnlinkButton record={record} onUnlink={onUnlink} />
        </li>
      ))}
    </ul>
  )
}

function RememberedFactsCard({ memories, projectId }: { memories: readonly Memory[]; projectId: string }): ReactNode {
  const unlinkMemory = useUnlinkMemory()
  const archiveMemory = useArchiveMemory()

  return (
    <SectionCard
      ariaLabel="Remembered facts and decisions"
      title="Remembered facts & decisions"
      icon={<Sparkles aria-hidden className="size-3.5 text-muted-foreground" />}
      count={memories.length}
    >
      <ul className="divide-y divide-border/60 px-4 py-1">
        {memories.map((memory) => (
          <li key={memory.id} className="group flex flex-col gap-1.5 py-2.5">
            <p className="text-xs leading-relaxed text-foreground">{memory.claim}</p>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-mono text-[10px] lb-tabular text-muted-foreground">
                <Badge tone={memory.kind === 'decision' ? 'accent' : 'neutral'}>{formatMemoryKind(memory.kind)}</Badge>
                {memory.confidence !== null ? <span>{Math.round(memory.confidence * 100)}%</span> : null}
              </div>
              <div className="flex items-center gap-2 text-[11px] opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                <button type="button" onClick={() => unlinkMemory.mutate({ memoryId: memory.id, recordType: 'project', recordId: projectId })} className="text-muted-foreground hover:text-destructive">
                  Unlink
                </button>
                <button type="button" onClick={() => archiveMemory.mutate(memory.id)} className="text-muted-foreground hover:text-destructive">
                  Archive
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </SectionCard>
  )
}
