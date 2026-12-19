import type { ReactNode } from 'react'
import { Folder } from 'lucide-react'
import { getProjectColor } from '../../lib/project-colors'
import { cn } from '../../lib/utils'

/** The same project color follows the user from sidebar to list to detail. */
export function ProjectFolder({
  name,
  compact = false,
}: {
  name: string
  compact?: boolean
}): ReactNode {
  const { hex } = getProjectColor(name)
  return (
    <span
      aria-hidden
      className={cn(
        'inline-grid shrink-0 place-items-center',
        compact ? 'size-10 rounded-xl' : 'size-[49px] rounded-[14px]',
      )}
      style={{ backgroundColor: `${hex}22`, color: hex }}
    >
      <Folder size={compact ? 21 : 26} fill="currentColor" />
    </span>
  )
}
