import type { ReactNode } from 'react'
import type { TaskAssignee } from '@local-brain/core'
import { InitialsAvatar } from '../../components/detail-fields'

/** Show one monogram while keeping every assignee available by name. */
export function TaskAssigneeAvatar({ people }: { people: readonly TaskAssignee[] }): ReactNode {
  const first = people[0]
  if (!first) return null
  const names = people.map((person) => person.personName).join(', ')
  return (
    <span title={names} className="inline-flex shrink-0">
      <span className="sr-only">Assigned to {names}</span>
      <InitialsAvatar name={first.personName} filled className="size-[26px] text-[11px]" />
    </span>
  )
}
