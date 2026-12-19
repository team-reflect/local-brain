import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'
import { ProjectFolder } from '../project-folder'

/** Keep the project visible beside a task note, with the full name available on hover. */
export function TaskProjectLabel({
  name,
  hasNote = false,
}: {
  name: string
  hasNote?: boolean
}): ReactNode {
  return (
    <span
      title={name}
      className={cn(
        'flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground',
        hasNote && 'max-w-1/2 shrink-0',
      )}
    >
      <ProjectFolder name={name} className="size-[13px]" />
      <span className="truncate">{name}</span>
    </span>
  )
}
