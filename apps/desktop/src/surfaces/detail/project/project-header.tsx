import type { ReactNode } from 'react'
import { Plus } from 'lucide-react'
import type { Project } from '@local-brain/core'
import { StatusBadge } from '../../../components/badge'
import { Button } from '../../../components/button'
import { DetailFields, type DetailField } from '../../../components/detail-fields'
import { getProjectColor } from '../../../lib/project-colors'
import { cn } from '../../../lib/utils'

/** Project Detail header with color badge, status, populated metadata chips, and Add task CTA. */
export function ProjectHeader({
  project,
  onAddTask,
}: {
  project: Project
  onAddTask: () => void
}): ReactNode {
  const color = getProjectColor(project.name)
  const metaEntries: Array<{ label: string; value: string | null }> = [
    { label: 'Kind', value: project.kind },
    { label: 'Started', value: project.startedOn },
    { label: 'Target', value: project.targetDate },
    { label: 'Completed', value: project.completedOn },
  ]
  const populated = metaEntries.filter((entry): entry is { label: string; value: string } =>
    Boolean(entry.value),
  )
  const emptyFields: DetailField[] = metaEntries
    .filter((entry) => !entry.value)
    .map((entry) => ({ label: entry.label, value: null }))

  return (
    <header className="flex flex-col gap-2.5 border-b border-border/80 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden className={cn('size-3 shrink-0 rounded-full', color.dot)} />
          <h1 className="truncate text-xl font-semibold tracking-tight text-foreground">
            {project.name}
          </h1>
          <StatusBadge status={project.status} />
        </div>
        <Button size="sm" variant="primary" onClick={onAddTask}>
          <Plus aria-hidden className="size-3.5" />
          Add task
        </Button>
      </div>
      {project.summary ? (
        <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">{project.summary}</p>
      ) : null}
      {populated.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {populated.map((chip) => (
            <span
              key={chip.label}
              className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-secondary/50 px-2 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground"
            >
              <span>{chip.label}</span>
              <span className="font-medium text-foreground">{chip.value}</span>
            </span>
          ))}
        </div>
      ) : null}
      {emptyFields.length > 0 ? (
        <DetailFields
          fields={emptyFields}
          hideEmpty
          emptyToggleLabel="Project details"
          className="pt-0.5"
        />
      ) : null}
    </header>
  )
}
