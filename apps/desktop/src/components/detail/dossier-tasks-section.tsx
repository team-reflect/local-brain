import { useState, type ReactNode } from 'react'
import { isOpenTaskStatus, type LinkedRecord, type LinkedTask } from '@local-brain/core'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Section } from '../section'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  usePinnedCompletingOrder,
  useTaskCompletionFeedback,
} from '../task-completion-feedback'
import { TaskList } from '../tasks'

interface DossierTasksSectionProps {
  title?: string
  tasks: readonly LinkedTask[]
  onUnlink?: (record: LinkedRecord) => void
  onOpenTask?: (task: LinkedTask) => void
}

/** Active-first linked tasks for Smart Dossiers with completed tasks collapsed by default. */
export function DossierTasksSection(props: DossierTasksSectionProps): ReactNode {
  if (props.tasks.length === 0) return null

  return (
    <TaskCompletionFeedbackProvider>
      <DossierTasksSectionContent {...props} />
    </TaskCompletionFeedbackProvider>
  )
}

function DossierTasksSectionContent({
  title = 'Active tasks',
  tasks,
  onUnlink,
  onOpenTask,
}: DossierTasksSectionProps): ReactNode {
  const [showCompleted, setShowCompleted] = useState(false)
  const feedback = useTaskCompletionFeedback()
  const completingIds = feedback?.completingIds
  const completingStatuses = feedback?.completingStatuses

  const activeTasks = tasks.filter(
    (task) => isOpenTaskStatus(task.status) || Boolean(completingIds?.has(task.id)),
  )
  const pinnedActiveTasks = usePinnedCompletingOrder(activeTasks, completingIds)
  const completedTasks = tasks.filter(
    (task) => !isOpenTaskStatus(task.status) && !completingIds?.has(task.id),
  )

  return (
    <Section title={pinnedActiveTasks.length > 0 ? title : 'Tasks'}>
      <div className="flex flex-col gap-2">
        <TaskCompletionFeedback />

        {pinnedActiveTasks.length > 0 ? (
          <TaskList
            tasks={pinnedActiveTasks}
            completingIds={completingIds}
            completingStatuses={completingStatuses}
            exitOnComplete
            {...(onOpenTask ? { onOpen: onOpenTask } : {})}
            {...(onUnlink ? { onUnlink } : {})}
          />
        ) : null}

        {completedTasks.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div>
              <button
                type="button"
                aria-expanded={showCompleted}
                onClick={() => setShowCompleted((current) => !current)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
              >
                {showCompleted ? (
                  <ChevronDown aria-hidden className="size-3.5" />
                ) : (
                  <ChevronRight aria-hidden className="size-3.5" />
                )}
                <span>
                  {showCompleted
                    ? 'Hide completed tasks'
                    : `Show ${completedTasks.length} completed ${completedTasks.length === 1 ? 'task' : 'tasks'}`}
                </span>
              </button>
            </div>
            {showCompleted ? (
              <TaskList
                tasks={completedTasks}
                {...(onOpenTask ? { onOpen: onOpenTask } : {})}
                {...(onUnlink ? { onUnlink } : {})}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </Section>
  )
}
