import type { ReactNode } from 'react'
import { Building2 } from 'lucide-react'
import { getProjectColor } from '../lib/project-colors'
import { cn } from '../lib/utils'

/** The directory's organization marker, shared by the list and profile. */
export function OrganizationAvatar({
  name,
  large = false,
}: {
  name: string
  large?: boolean
}): ReactNode {
  return (
    <span
      aria-hidden
      className={cn(
        'grid shrink-0 place-items-center',
        large ? 'size-18 rounded-[20px]' : 'size-[38px] rounded-[10px]',
        getProjectColor(name).badge,
      )}
    >
      <Building2 size={large ? 38 : 20} strokeWidth={1.7} />
    </span>
  )
}
