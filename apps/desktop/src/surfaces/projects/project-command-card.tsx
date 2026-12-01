import type { ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import type { ProjectSummary } from '@local-brain/core'
import { StatusBadge } from '../../components/badge'
import { InitialsAvatar } from '../../components/detail-fields'
import { formatRelativeTimestamp, formatShortDate } from '../../lib/date-format'
import { getProjectColor } from '../../lib/project-colors'
import { cn } from '../../lib/utils'

export interface ProjectCommandCardProps {
  project: ProjectSummary
  nowMs: number
  today: string
  referenceYear: number
  onOpenProject: () => void
  onOpenTask: (taskId: string) => void
  onOpenPerson: (personId: string) => void
}

/** Command card for one project in the Projects bento grid. */
export function ProjectCommandCard({
  project,
  nowMs,
  today,
  referenceYear,
  onOpenProject,
  onOpenTask,
  onOpenPerson,
}: ProjectCommandCardProps): ReactNode {
  const color = getProjectColor(project.name)
  const archived = project.archivedAt !== null
  const badgeStatus =
    archived && project.status.toLowerCase() === 'active'
      ? 'archived'
      : project.status.toLowerCase() !== 'active'
        ? project.status
        : null

  const nextTask = project.nextDueTask
  const nextDueDate = nextTask?.dueAt?.slice(0, 10) ?? null
  const nextDueOverdue = nextDueDate !== null && nextDueDate < today
  const nextDueLabel = nextTask?.dueAt ? formatShortDate(nextTask.dueAt, referenceYear) : null

  return (
    <article
      className={cn(
        'lb-card-elevated group relative flex min-w-0 flex-col overflow-hidden rounded-xl transition-all duration-150',
        'hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-md focus-within:ring-2 focus-within:ring-ring/40',
        archived && 'opacity-80',
      )}
    >
      <div
        aria-hidden
        className="h-[3px] w-full shrink-0 opacity-85 transition-opacity group-hover:opacity-100"
        style={{ backgroundColor: color.hex }}
      />

      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden className={cn('size-2.5 shrink-0 rounded-full', color.dot)} />
            <h2 className="min-w-0 truncate text-[15px] font-semibold tracking-tight text-foreground">
              <button
                type="button"
                onClick={onOpenProject}
                className="max-w-full truncate rounded-sm text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring after:absolute after:inset-0 after:content-['']"
              >
                {project.name}
              </button>
            </h2>
          </div>
          {badgeStatus ? <StatusBadge status={badgeStatus} /> : null}
        </div>

        {project.summary ? (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {project.summary}
          </p>
        ) : null}

        <div
          aria-label="Project pulse metrics"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground"
        >
          <span className={cn(project.openTaskCount > 0 && 'font-medium text-foreground')}>
            {project.openTaskCount} active
          </span>
          <span aria-hidden className="text-border">
            ·
          </span>
          <span
            className={cn(
              project.waitingTaskCount > 0 && 'font-medium text-amber-700 dark:text-amber-400',
            )}
          >
            {project.waitingTaskCount} waiting
          </span>
          <span aria-hidden className="text-border">
            ·
          </span>
          <span title="Linked interactions in the last 14 days">
            {project.recentInteractionCount} recent
          </span>
        </div>

        {nextTask ? (
          <button
            type="button"
            onClick={() => onOpenTask(nextTask.id)}
            aria-label={`Inspect next task: ${nextTask.title}`}
            className="relative z-10 flex w-full items-center gap-1.5 rounded-lg border border-border/75 bg-secondary/45 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-border hover:bg-secondary"
          >
            <span className="shrink-0 font-medium text-muted-foreground">Next:</span>
            <span className="min-w-0 flex-1 truncate text-foreground">{nextTask.title}</span>
            {nextDueLabel ? (
              <span
                className={cn(
                  'shrink-0 font-mono text-[11px] tabular-nums',
                  nextDueOverdue ? 'font-medium text-destructive' : 'text-muted-foreground',
                )}
              >
                · {nextDueLabel}
              </span>
            ) : null}
            <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
          </button>
        ) : null}

        <div className="mt-auto flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
          {project.topPeople.length > 0 ? (
            <div className="relative z-10 flex items-center -space-x-1.5" aria-label="Key people">
              {project.topPeople.slice(0, 4).map((person) => (
                <button
                  key={person.id}
                  type="button"
                  title={person.name}
                  aria-label={`Inspect ${person.name}`}
                  onClick={() => onOpenPerson(person.id)}
                  className="rounded-full ring-2 ring-card transition-transform hover:z-20 hover:scale-105 focus-visible:z-20"
                >
                  <InitialsAvatar name={person.name} size="sm" />
                </button>
              ))}
            </div>
          ) : (
            <span className="text-[11px] text-muted-foreground/70">No people linked</span>
          )}
          <span
            title={`Last activity ${project.lastActivityAt.slice(0, 10)}`}
            className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground"
          >
            {formatRelativeTimestamp(project.lastActivityAt, nowMs)}
          </span>
        </div>
      </div>
    </article>
  )
}
