import type { Organization, Person } from '@local-brain/core'
import { Badge } from '../../components/badge'
import type { Column } from '../../components/data-list'
import { StrengthMeter } from '../../components/detail'
import { InitialsAvatar } from '../../components/detail-fields'
import { formatLastSeen } from '../../lib/date-format'

/** Module-level virtualized table columns for the Network Organizations directory. */
export const ORGANIZATION_COLUMNS: Column<Organization>[] = [
  {
    key: 'name',
    header: 'Name',
    width: 'minmax(14rem, 1fr)',
    render: (org) => (
      <div className="flex min-w-0 items-center gap-2.5">
        <InitialsAvatar name={org.name} size="sm" />
        <span className="truncate font-medium text-foreground">{org.name}</span>
      </div>
    ),
  },
  {
    key: 'headline',
    header: 'Headline',
    width: 'minmax(14rem, 1.35fr)',
    render: (org) =>
      org.headline ? (
        <span className="block truncate text-muted-foreground">{org.headline}</span>
      ) : (
        <span className="sr-only">No headline</span>
      ),
  },
  {
    key: 'domain',
    header: 'Domain',
    width: '13rem',
    className: 'w-52',
    render: (org) =>
      org.domain ? (
        <span className="inline-flex max-w-full items-center truncate rounded-md border border-border/70 bg-secondary/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
          {org.domain}
        </span>
      ) : (
        <span className="sr-only">No domain</span>
      ),
  },
]

/** Module-level virtualized table columns for the Network People directory. */
export const PEOPLE_COLUMNS: Column<Person>[] = [
  {
    key: 'name',
    header: 'Name',
    width: 'minmax(14rem, 1fr)',
    render: (person) => (
      <div className="flex min-w-0 items-center gap-2.5">
        <InitialsAvatar name={person.fullName} size="sm" />
        <span className="truncate font-medium text-foreground">{person.fullName}</span>
        {person.isSelf ? <Badge tone="accent">You</Badge> : null}
      </div>
    ),
  },
  {
    key: 'headline',
    header: 'Headline',
    width: 'minmax(14rem, 1.3fr)',
    render: (person) => {
      const headline = person.headline ?? person.currentTitle
      return headline ? (
        <span className="block truncate text-muted-foreground">{headline}</span>
      ) : (
        <span className="sr-only">No headline</span>
      )
    },
  },
  {
    key: 'strength',
    header: 'Strength',
    width: '6.5rem',
    className: 'w-26',
    render: (person) => <StrengthMeter strength={person.relationshipStrength} />,
  },
  {
    key: 'lastSeen',
    header: 'Last seen',
    width: '7.5rem',
    className: 'w-30 text-right',
    render: (person) => {
      const label = formatLastSeen(person.lastSeenAt)
      return label ? (
        <span
          title={person.lastSeenAt?.slice(0, 10) ?? undefined}
          className="tabular-nums font-mono text-[11px] text-muted-foreground"
        >
          {label}
        </span>
      ) : (
        <span className="sr-only">Never seen</span>
      )
    },
  },
]
