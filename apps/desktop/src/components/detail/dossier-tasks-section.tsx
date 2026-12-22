import { useState, type ReactNode } from 'react'
import { isOpenTaskStatus, type LinkedTask } from '@local-brain/core'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Alert } from '../alert'
import { Section } from '../section'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  useTaskCompletionFeedback,
} from '../task-completion-feedback'
import { TaskList } from '../tasks'
import { useUnlinkFeedback, type UnlinkHandler } from '../use-unlink-feedback'

interface DossierTasksSectionProps {
  title?: string
  tasks: readonly LinkedTask[]
  onUnlink?: UnlinkHandler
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
  const { unlink, error: unlinkError } = useUnlinkFeedback(onUnlink)
  const feedback = useTaskCompletionFeedback()
  const completingIds = feedback?.completingIds
  const completingStatuses = feedback?.completingStatuses

  const activeTasks = tasks.filter(
    (task) => isOpenTaskStatus(task.status) || Boolean(completingIds?.has(task.id)),
  )
  const completedTasks = tasks.filter(
    (task) => !isOpenTaskStatus(task.status) && !completingIds?.has(task.id),
  )

  return (
    <Section title={activeTasks.length > 0 ? title : 'Tasks'}>
      <div className="flex flex-col gap-2">
        <TaskCompletionFeedback />
        {unlinkError ? <Alert variant="error">{unlinkError}</Alert> : null}

        {activeTasks.length > 0 ? (
          <TaskList showProjectLabel
            tasks={activeTasks}
            completingIds={completingIds}
            completingStatuses={completingStatuses}
            exitOnComplete
            {...(onOpenTask ? { onOpen: onOpenTask } : {})}
            {...(unlink ? { onUnlink: unlink } : {})}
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
              <TaskList showProjectLabel
                tasks={completedTasks}
                {...(onOpenTask ? { onOpen: onOpenTask } : {})}
                {...(unlink ? { onUnlink: unlink } : {})}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </Section>
  )
}
