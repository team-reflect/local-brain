import type { ReactNode } from 'react'
import type { Organization, Person } from '@local-brain/core'
import { InitialsAvatar } from '../../components/detail-fields'
import { OrganizationAvatar } from '../../components/organization-avatar'
import { formatLastSeen } from '../../lib/date-format'

/** Compact, two-line contact or organization in the virtual directory. */
export function DirectoryRow({
  row,
  selected,
  company,
  peopleCount,
}: {
  row: Person | Organization
  selected: boolean
  company: string | undefined
  peopleCount: number | undefined
}): ReactNode {
  const person = 'fullName' in row
  const name = person ? row.fullName : row.name
  const subtitle = person
    ? (company ?? row.headline ?? row.currentTitle ?? row.primaryEmail)
    : (row.domain ?? row.headline ?? row.industry)
  const hint = person
    ? row.isSelf
      ? 'You'
      : formatLastSeen(row.lastSeenAt)
    : peopleCount === undefined
      ? null
      : peopleCount === 1
        ? '1 person'
        : `${peopleCount} people`

  return (
    <div className="flex min-w-0 items-center gap-3" aria-current={selected ? 'true' : undefined}>
      {person ? (
        <InitialsAvatar name={name} filled className="size-[38px] text-sm" />
      ) : (
        <OrganizationAvatar name={name} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-1.5">
          <span className="truncate text-[15px] font-medium tracking-tight">{name}</span>
          {hint ? <span className="shrink-0 text-xs text-muted-foreground">{hint}</span> : null}
        </div>
        {subtitle ? <div className="truncate text-[13px] text-muted-foreground">{subtitle}</div> : null}
      </div>
    </div>
  )
}
