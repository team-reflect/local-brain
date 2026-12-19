import type { ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { LinkedRecord, LinkedTask } from '@local-brain/core'
import { TaskCompletionControl } from '../../../components/task-completion-control'
import { ProjectUnlinkButton } from './project-unlink-button'

/** Collapsible completed-tasks disclosure for Project Detail. */
export function ProjectCompletedTasks({
  tasks,
  open,
  onToggle,
  onOpenTask,
  onUnlink,
}: {
  tasks: readonly LinkedTask[]
  open: boolean
  onToggle: () => void
  onOpenTask: (id: string) => void
  onUnlink: (record: LinkedRecord) => void
}): ReactNode {
  return (
    <section aria-label="Completed tasks" className="pt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        aria-label={`Completed tasks ${tasks.length}`}
        className="inline-flex items-center gap-1.5 rounded py-1 text-left text-[13.5px] text-muted-foreground hover:text-primary"
      >
        <span className="inline-flex items-center gap-1.5">
          {open ? (
            <ChevronDown aria-hidden className="size-3.5" />
          ) : (
            <ChevronRight aria-hidden className="size-3.5" />
          )}
          <span>Completed</span>
        </span>
        <span className="tabular-nums">{tasks.length}</span>
      </button>
      {open ? (
        <ul className="divide-y divide-border/60">
          {tasks.map((task) => (
            <li key={task.id} className="group relative flex min-h-11 items-center gap-3 pr-12">
              <TaskCompletionControl
                id={task.id}
                title={task.title}
                status={task.status}
                className="size-5"
              />
              <button
                type="button"
                onClick={() => onOpenTask(task.id)}
                className="flex min-w-0 flex-1 items-center py-1 text-left text-sm"
              >
                <span className="truncate text-muted-foreground line-through">{task.title}</span>
              </button>
              <ProjectUnlinkButton record={task} onUnlink={onUnlink} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
