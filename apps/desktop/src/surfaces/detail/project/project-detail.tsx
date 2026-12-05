import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { FileText, MessageSquare, Sparkles } from 'lucide-react'
import { isOpenTaskStatus, localDateString, type LinkedTask } from '@local-brain/core'
import { Badge } from '../../../components/badge'
import { DetailPage } from '../../../components/detail-page'
import { useInspector } from '../../../components/inspector-sheet'
import { MemoryList } from '../../../components/memory-list'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  usePinnedCompletingOrder,
  useTaskCompletionFeedback,
} from '../../../components/task-completion-feedback'
import { TaskCreateDialog } from '../../../components/task-create-dialog'
import { formatShortDate } from '../../../lib/date-format'
import {
  useMemoriesForRecord,
  useProject,
  useProjectLinks,
  useUnlinkFrom,
} from '../../../lib/queries'
import { filterPastLinkedInteractions } from '../../../lib/record-format'
import { cn } from '../../../lib/utils'
import { ProjectActiveTasksCard, sortActiveProjectTasks } from './project-active-tasks-card'
import { ProjectCompletedTasks } from './project-completed-tasks'
import { ProjectEntityList } from './project-entity-list'
import { ProjectHeader } from './project-header'
import { ProjectLinkedRow, ProjectSectionCard } from './project-section-card'

/** Action-first 2-column Project Detail workspace (adapts to single-column inside InspectorSheet). */
export function ProjectDetail({ id }: { id: string }): ReactNode {
  return (
    <TaskCompletionFeedbackProvider key={id}>
      <ProjectDetailContent id={id} />
    </TaskCompletionFeedbackProvider>
  )
}

function ProjectDetailContent({ id }: { id: string }): ReactNode {
  const project = useProject(id)
  const links = useProjectLinks(id)
  const memories = useMemoriesForRecord('project', id)
  const onUnlink = useUnlinkFrom({ kind: 'project', id })
  const { target: inspectorTarget, openInspector } = useInspector()
  const feedback = useTaskCompletionFeedback()
  const completingIds = feedback?.completingIds
  const completingStatuses = feedback?.completingStatuses
  const [completedOpen, setCompletedOpen] = useState(false)
  const [taskCreateOpen, setTaskCreateOpen] = useState(false)

  // Keep tasks that were open during this visit visible in the active card for
  // instant undo/reopen without mutating refs during render.
  const [sessionActive, setSessionActive] = useState<{
    projectId: string
    ids: ReadonlySet<string>
  }>(() => ({ projectId: id, ids: new Set() }))

  useEffect(() => {
    setCompletedOpen(false)
    setTaskCreateOpen(false)
    setSessionActive({ projectId: id, ids: new Set() })
  }, [id])

  useEffect(() => {
    const tasks = links.data?.tasks
    if (!tasks || tasks.length === 0) return
    setSessionActive((prev) => {
      const base = prev.projectId === id ? prev.ids : new Set<string>()
      let changed = prev.projectId !== id
      const next = new Set(base)
      for (const task of tasks) {
        if (isOpenTaskStatus(task.status) && !next.has(task.id)) {
          next.add(task.id)
          changed = true
        }
      }
      return changed ? { projectId: id, ids: next } : prev
    })
  }, [id, links.data?.tasks])

  const inInspector = inspectorTarget?.kind === 'project' && inspectorTarget.id === id
  const now = new Date()
  const today = localDateString(now)
  const referenceYear = now.getFullYear()
  const sessionActiveIds = sessionActive.projectId === id ? sessionActive.ids : null

  const { activeTasks, completedTasks, pastInteractions } = useMemo(() => {
    const active: LinkedTask[] = []
    const completed: LinkedTask[] = []
    for (const task of links.data?.tasks ?? []) {
      if (!isOpenTaskStatus(task.status) && !sessionActiveIds?.has(task.id)) {
        completed.push(task)
      } else {
        active.push(task)
      }
    }
    return {
      activeTasks: sortActiveProjectTasks(active, today, completingStatuses),
      completedTasks: completed,
      pastInteractions: filterPastLinkedInteractions(links.data?.interactions ?? [], new Date()),
    }
  }, [completingStatuses, links.data?.interactions, links.data?.tasks, sessionActiveIds, today])

  const pinnedActiveTasks = usePinnedCompletingOrder(activeTasks, completingIds)

  const people = links.data?.people ?? []
  const organizations = links.data?.organizations ?? []
  const documents = links.data?.documents ?? []
  const projectMemories = memories.data ?? []
  const hasRightRail =
    people.length + organizations.length + documents.length + projectMemories.length > 0

  return (
    <DetailPage
      query={project}
      notFoundTitle="Project not found"
      errorTitle="Could not load this project"
      className="@container mx-auto flex w-full max-w-5xl flex-col gap-6 pb-8"
    >
      {(p) => (
        <>
          <ProjectHeader project={p} onAddTask={() => setTaskCreateOpen(true)} />
          <TaskCompletionFeedback />
          <div
            data-layout={inInspector ? 'inspector' : 'page'}
            className={cn(
              'grid grid-cols-1 gap-6',
              !inInspector &&
                hasRightRail &&
                '@3xl:grid-cols-[minmax(0,1.55fr)_minmax(280px,1fr)] lg:grid-cols-[minmax(0,1.55fr)_minmax(280px,1fr)]',
            )}
          >
            <div className="flex min-w-0 flex-col gap-6">
              <ProjectActiveTasksCard
                tasks={pinnedActiveTasks}
                today={today}
                referenceYear={referenceYear}
                completingIds={completingIds}
                onAddTask={() => setTaskCreateOpen(true)}
                onOpenTask={(taskId) => openInspector({ kind: 'task', id: taskId })}
                onUnlink={onUnlink}
              />
              {p.notes ? (
                <section aria-label="Notes" className="lb-card-elevated rounded-xl p-4">
                  <h2 className="text-xs font-semibold tracking-tight text-foreground">Notes</h2>
                  <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                    {p.notes}
                  </p>
                </section>
              ) : null}
              {pastInteractions.length > 0 ? (
                <ProjectSectionCard
                  ariaLabel="Recent activity"
                  title="Recent activity"
                  icon={<MessageSquare aria-hidden className="size-3.5 text-muted-foreground" />}
                  count={pastInteractions.length}
                >
                  <ul className="divide-y divide-border/60 p-1.5">
                    {pastInteractions.map((item) => (
                      <ProjectLinkedRow
                        key={item.id}
                        record={item}
                        onOpen={() => openInspector({ kind: 'interaction', id: item.id })}
                        onUnlink={onUnlink}
                        trailing={
                          item.subtitle ? (
                            <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                              {formatShortDate(item.subtitle, referenceYear)}
                            </span>
                          ) : null
                        }
                      />
                    ))}
                  </ul>
                </ProjectSectionCard>
              ) : null}
              {completedTasks.length > 0 ? (
                <ProjectCompletedTasks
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
                  <ProjectSectionCard
                    ariaLabel="Key people and organizations"
                    title="Key people & organizations"
                  >
                    <div className="flex flex-col divide-y divide-border/60 p-1.5">
                      {people.length > 0 ? (
                        <ProjectEntityList
                          label="People"
                          kind="person"
                          records={people}
                          onOpen={(recordId) => openInspector({ kind: 'person', id: recordId })}
                          onUnlink={onUnlink}
                        />
                      ) : null}
                      {organizations.length > 0 ? (
                        <ProjectEntityList
                          label="Organizations"
                          kind="organization"
                          records={organizations}
                          onOpen={(recordId) =>
                            openInspector({ kind: 'organization', id: recordId })
                          }
                          onUnlink={onUnlink}
                        />
                      ) : null}
                    </div>
                  </ProjectSectionCard>
                ) : null}
                {documents.length > 0 ? (
                  <ProjectSectionCard
                    ariaLabel="Documents"
                    title="Documents"
                    icon={<FileText aria-hidden className="size-3.5 text-muted-foreground" />}
                    count={documents.length}
                  >
                    <ul className="divide-y divide-border/60 p-1.5">
                      {documents.map((doc) => (
                        <ProjectLinkedRow
                          key={doc.id}
                          record={doc}
                          onOpen={() => openInspector({ kind: 'document', id: doc.id })}
                          onUnlink={onUnlink}
                          trailing={doc.subtitle ? <Badge>{doc.subtitle}</Badge> : null}
                        />
                      ))}
                    </ul>
                  </ProjectSectionCard>
                ) : null}
                {projectMemories.length > 0 ? (
                  <ProjectSectionCard
                    ariaLabel="Remembered facts and decisions"
                    title="Remembered facts & decisions"
                    icon={<Sparkles aria-hidden className="size-3.5 text-muted-foreground" />}
                    count={projectMemories.length}
                  >
                    <MemoryList
                      records={projectMemories}
                      recordType="project"
                      recordId={id}
                      variant="card"
                    />
                  </ProjectSectionCard>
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
        </>
      )}
    </DetailPage>
  )
}
