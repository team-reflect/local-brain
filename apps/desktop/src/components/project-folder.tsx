import type { ReactNode } from 'react'
import { Folder } from 'lucide-react'
import { getProjectColor } from '../lib/project-colors'
import { cn } from '../lib/utils'

/** A color-matched project marker for navigation, task labels and project pages. */
export function ProjectFolder({
  name,
  className,
}: {
  name: string
  className?: string
}): ReactNode {
  return (
    <Folder
      aria-hidden
      className={cn('size-6 shrink-0', className)}
      style={{ color: getProjectColor(name).hex }}
      fill="currentColor"
      fillOpacity={0.16}
    />
  )
}
