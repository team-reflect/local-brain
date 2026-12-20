import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { isOpenTaskStatus, localDateString, type LinkedTask } from '@local-brain/core'
import { DetailFields } from '../../../components/detail-fields'
import { Loading } from '../../../components/loading'
import { QueryError } from '../../../components/query-error'
import { DetailPage } from '../../../components/detail-page'
import { useInspector } from '../../../components/inspector-sheet'
import { MemoryList } from '../../../components/memory-list'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  useTaskCompletionFeedback,
} from '../../../components/task-completion-feedback'
import { TaskCreateDialog } from '../../../components/task-create-dialog'
import { useMemoriesForRecord, useProject, useProjectLinks, useUnlinkFrom } from '../../../lib/queries'
import { filterPastLinkedInteractions } from '../../../lib/record-format'
import { cn } from '../../../lib/utils'
import { usePaneScroll } from '../../../routing/use-pane-scroll'
import { isArchivedProject } from '../../projects/project-status'
import { ProjectActiveTasks, sortActiveProjectTasks } from './project-active-tasks'
import { ProjectCompletedTasks } from './project-completed-tasks'
import { ProjectHeader } from './project-header'
import { ProjectRecordList } from './project-record-list'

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

  // Keep tasks that were open during this visit visible under Open tasks for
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

  const people = links.data?.people ?? []
  const organizations = links.data?.organizations ?? []
  const documents = links.data?.documents ?? []
  const projectMemories = memories.data ?? []
  const showOpenTasks = activeTasks.length > 0 || (project.data && !isArchivedProject(project.data))
  const hasRightRail =
    people.length + organizations.length + documents.length + projectMemories.length > 0
  const split = !inInspector && hasRightRail
  const panesReady = split && !!project.data && !links.isPending && !memories.isPending
  const workScroll = usePaneScroll('project-work', panesReady)
  const contextScroll = usePaneScroll('project-context', panesReady)
  const details = project.data && (
    <DetailFields
      fields={[
        { label: 'Kind', value: project.data.kind },
        { label: 'Started', value: project.data.startedOn },
        { label: 'Target', value: project.data.targetDate },
        { label: 'Completed', value: project.data.completedOn },
      ].filter((field) => !field.value)}
      hideEmpty
      emptyToggleLabel="Project details"
      className="empty:hidden"
    />
  )

  return (
    <DetailPage
      query={project}
      notFoundTitle="Project not found"
      errorTitle="Could not load this project"
      className={cn(
        '@container mx-auto flex w-full max-w-5xl flex-col gap-section',
        split ? 'lb-project-page @max-[760px]:pb-5' : 'pb-5',
        inInspector && '[--control:32px]',
      )}
    >
      {(p) => (
        <>
          <ProjectHeader
            project={p}
            inInspector={inInspector}
            onAddTask={() => setTaskCreateOpen(true)}
          />
          <TaskCompletionFeedback />
          {links.isError ? (
            <QueryError
              title="Could not load project links"
              error={links.error}
              onRetry={() => void links.refetch()}
            />
          ) : null}
          <div
            data-layout={inInspector ? 'inspector' : 'page'}
            className={cn('grid gap-y-section', split ? 'lb-project-columns' : 'grid-cols-1')}
          >
            <section
              {...(split && workScroll)}
              tabIndex={split ? 0 : undefined}
              aria-label="Project work"
              className="flex min-w-0 flex-col gap-section"
            >
              {links.data && (showOpenTasks || completedTasks.length > 0) ? (
                <div>
                  {showOpenTasks ? (
                    <ProjectActiveTasks
                      tasks={activeTasks}
                      today={today}
                      completingIds={completingIds}
                      onOpenTask={(taskId) => openInspector({ kind: 'task', id: taskId })}
                      onOpenPerson={(personId) => openInspector({ kind: 'person', id: personId })}
                      onUnlink={onUnlink}
                    />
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
              ) : links.isLoading ? (
                <Loading />
              ) : null}
              <ProjectRecordList
                title="Recent activity"
                records={pastInteractions}
                today={today}
                onOpen={(id) => openInspector({ kind: 'interaction', id })}
                onUnlink={onUnlink}
              />
              {p.notes ? (
                <section aria-label="Notes">
                  <h2 className="text-lg font-semibold tracking-tight">Notes</h2>
                  <p className="mt-1.5 text-base leading-normal whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {p.notes}
                  </p>
                </section>
              ) : null}
            </section>

            {hasRightRail ? (
              <aside
                {...(split && contextScroll)}
                tabIndex={split ? 0 : undefined}
                aria-label="Project context"
                className="flex min-w-0 flex-col gap-section"
              >
                <ProjectRecordList
                  title="People"
                  records={people}
                  today={today}
                  onOpen={(id) => openInspector({ kind: 'person', id })}
                  onUnlink={onUnlink}
                />
                <ProjectRecordList
                  title={organizations.length === 1 ? 'Organization' : 'Organizations'}
                  records={organizations}
                  today={today}
                  onOpen={(id) => openInspector({ kind: 'organization', id })}
                  onUnlink={onUnlink}
                />
                <ProjectRecordList
                  title="Documents"
                  records={documents}
                  today={today}
                  onOpen={(id) => openInspector({ kind: 'document', id })}
                  onUnlink={onUnlink}
                />
                {projectMemories.length > 0 ? (
                  <section aria-label="Remembered facts and decisions" className="[&>ul]:px-0">
                    <h2 className="text-lg font-semibold tracking-tight">
                      Remembered facts &amp; decisions
                    </h2>
                    <MemoryList
                      records={projectMemories}
                      recordType="project"
                      recordId={id}
                      variant="card"
                    />
                  </section>
                ) : null}
                {details}
              </aside>
            ) : null}
          </div>
          {!hasRightRail ? details : null}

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
