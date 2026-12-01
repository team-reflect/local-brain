import type { ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { LinkedRecord, LinkedTask } from '@local-brain/core'
import { TaskCompletionControl } from '../../../components/task-completion-control'
import { ProjectUnlinkButton } from './project-section-card'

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
    <section aria-label="Completed tasks" className="rounded-xl border border-border/80 bg-card/60">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="inline-flex items-center gap-1.5">
          {open ? (
            <ChevronDown aria-hidden className="size-3.5" />
          ) : (
            <ChevronRight aria-hidden className="size-3.5" />
          )}
          <span>Completed tasks</span>
        </span>
        <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
          {tasks.length}
        </span>
      </button>
      {open ? (
        <ul className="divide-y divide-border/60 border-t border-border/70 p-1.5">
          {tasks.map((task) => (
            <li
              key={task.id}
              className="group flex min-h-8 items-center gap-2 rounded-lg px-2.5 py-0.5 transition-colors hover:bg-secondary/60"
            >
              <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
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
