import type { ReactNode } from 'react'
import type { Organization, Person } from '@local-brain/core'
import { InitialsAvatar } from '../../components/detail-fields'
import { OrganizationAvatar } from '../../components/organization-avatar'
import { formatLastSeen } from '../../lib/date-format'

/** Shared by the measured row and the virtualizer before it has mounted. */
export const DIRECTORY_ROW_HEIGHT = 54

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
    <div
      className="flex min-w-0 items-center gap-2.5"
      style={{ height: DIRECTORY_ROW_HEIGHT }}
      aria-current={selected ? 'true' : undefined}
    >
      {person ? (
        <InitialsAvatar name={name} filled className="size-8 text-xs" />
      ) : (
        <OrganizationAvatar name={name} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-1.5">
          <span className="truncate text-base font-medium tracking-tight">{name}</span>
          {hint ? <span className="shrink-0 text-xs text-muted-foreground">{hint}</span> : null}
        </div>
        {subtitle ? <div className="truncate text-xs text-muted-foreground">{subtitle}</div> : null}
      </div>
    </div>
  )
}
