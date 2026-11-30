import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Organization, PeopleSort, Person } from '@local-brain/core'
import { Search, X } from 'lucide-react'
import { Badge } from '../components/badge'
import { Button } from '../components/button'
import { DataList, type Column } from '../components/data-list'
import { InitialsAvatar } from '../components/detail-fields'
import { EmptyState } from '../components/empty-state'
import { useInspector } from '../components/inspector-sheet'
import { PageHead } from '../components/page-head'
import { StrengthMeter, formatLastSeen } from '../components/record-detail-sections'
import { Drawer, DrawerContent, DrawerTitle } from '../components/ui/drawer'
import { useOrganizations, usePeople } from '../lib/queries'
import { cn } from '../lib/utils'
import { useRouter } from '../routing/router'
import { OrganizationDetail } from './detail/organization'
import { PersonDetail } from './detail/person'
import { GraphSurface } from './graph'

const TABS = [
  { key: 'graph', label: 'Graph' },
  { key: 'people', label: 'People' },
  { key: 'organizations', label: 'Organizations' },
] as const

const PEOPLE_SORTS: ReadonlyArray<{ key: PeopleSort; label: string }> = [
  { key: 'strength', label: 'Closest' },
  { key: 'recent', label: 'Recently seen' },
  { key: 'name', label: 'A–Z' },
]

type NetworkTab = (typeof TABS)[number]['key']

type NetworkDetail =
  | { kind: 'person'; id: string }
  | { kind: 'organization'; id: string }

function matchesPersonFilter(person: Person, needle: string): boolean {
  return (
    person.fullName.toLowerCase().includes(needle) ||
    (person.preferredName?.toLowerCase().includes(needle) ?? false) ||
    (person.headline?.toLowerCase().includes(needle) ?? false) ||
    (person.currentTitle?.toLowerCase().includes(needle) ?? false) ||
    (person.primaryEmail?.toLowerCase().includes(needle) ?? false) ||
    (person.location?.toLowerCase().includes(needle) ?? false) ||
    (person.city?.toLowerCase().includes(needle) ?? false)
  )
}

function matchesOrganizationFilter(org: Organization, needle: string): boolean {
  return (
    org.name.toLowerCase().includes(needle) ||
    (org.headline?.toLowerCase().includes(needle) ?? false) ||
    (org.domain?.toLowerCase().includes(needle) ?? false) ||
    (org.industry?.toLowerCase().includes(needle) ?? false) ||
    (org.location?.toLowerCase().includes(needle) ?? false)
  )
}

export function NetworkSurface({
  tab,
  detail,
}: {
  tab: NetworkTab
  detail?: NetworkDetail
}): ReactNode {
  const { navigate, back, canBack } = useRouter()
  const { openInspector } = useInspector()
  const [peopleSort, setPeopleSort] = useState<PeopleSort>('strength')
  const [filterText, setFilterText] = useState('')
  const people = usePeople({ sort: peopleSort })
  const organizations = useOrganizations()

  // Clear the quick filter when switching between People and Organizations.
  useEffect(() => {
    setFilterText('')
  }, [tab])

  const normalizedFilter = filterText.trim().toLowerCase()

  const filteredPeople = useMemo(() => {
    const rows = people.data ?? []
    if (!normalizedFilter) return rows
    return rows.filter((person) => matchesPersonFilter(person, normalizedFilter))
  }, [normalizedFilter, people.data])

  const filteredOrganizations = useMemo(() => {
    const rows = organizations.data ?? []
    if (!normalizedFilter) return rows
    return rows.filter((org) => matchesOrganizationFilter(org, normalizedFilter))
  }, [normalizedFilter, organizations.data])

  const orgColumns: Column<Organization>[] = [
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

  const peopleColumns: Column<Person>[] = [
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
            className="lb-tabular font-mono text-[11px] text-muted-foreground"
          >
            {label}
          </span>
        ) : (
          <span className="sr-only">Never seen</span>
        )
      },
    },
  ]

  const totalCount =
    tab === 'people' ? (people.data?.length ?? 0) : (organizations.data?.length ?? 0)
  const visibleCount =
    tab === 'people' ? filteredPeople.length : filteredOrganizations.length

  return (
    <>
      <div className="flex h-full min-h-0 w-full flex-col gap-4">
        <PageHead
          eyebrow="Workspace"
          title="Network"
          actions={
            <NetworkSegmentedTabs
              tab={tab}
              onSelect={(nextTab) => navigate({ kind: 'network', tab: nextTab })}
            />
          }
        />

        {tab === 'graph' ? (
          <div
            className="relative h-full min-h-0 flex-1 overflow-hidden"
            data-testid="network-graph-layout"
          >
            <GraphSurface showHeader={false} className="max-w-none" />
          </div>
        ) : (
          <div
            className="flex min-h-0 flex-1 flex-col gap-3"
            data-testid="network-list-layout"
          >
            {/* Directory Toolbar: Live quick-filter + sort toggle + live count */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="relative flex min-w-[15rem] flex-1 max-w-sm items-center">
                <Search
                  aria-hidden
                  className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
                />
                <input
                  type="text"
                  value={filterText}
                  onChange={(event) => setFilterText(event.target.value)}
                  placeholder={
                    tab === 'people'
                      ? 'Filter people by name, headline, or email…'
                      : 'Filter organizations by name, headline, or domain…'
                  }
                  aria-label={tab === 'people' ? 'Filter people' : 'Filter organizations'}
                  className="h-8 w-full rounded-lg border border-input bg-card pl-8 pr-7 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
                />
                {filterText ? (
                  <button
                    type="button"
                    onClick={() => setFilterText('')}
                    aria-label="Clear filter"
                    className="absolute right-2 inline-flex size-4 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {totalCount > 0 ? (
                  <span className="lb-tabular font-mono text-[11px] text-muted-foreground">
                    {normalizedFilter
                      ? `${visibleCount} of ${totalCount}`
                      : `${totalCount} ${tab === 'people' ? (totalCount === 1 ? 'person' : 'people') : totalCount === 1 ? 'organization' : 'organizations'}`}
                  </span>
                ) : null}

                {tab === 'people' ? (
                  <div
                    role="group"
                    aria-label="Sort people"
                    className="inline-flex items-center rounded-lg border border-border bg-secondary/70 p-0.5"
                  >
                    {PEOPLE_SORTS.map((option) => {
                      const active = peopleSort === option.key
                      return (
                        <button
                          key={option.key}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setPeopleSort(option.key)}
                          className={cn(
                            'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                            active
                              ? 'bg-card text-foreground shadow-2xs'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {option.label}
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="min-h-0 flex-1">
              {tab === 'people' ? (
                <DataList
                  rows={filteredPeople}
                  columns={peopleColumns}
                  rowKey={(person) => person.id}
                  isLoading={people.isLoading}
                  error={people.error}
                  errorTitle="Could not load people"
                  onRetry={() => void people.refetch()}
                  onRowClick={(person) => openInspector({ kind: 'person', id: person.id })}
                  empty={
                    normalizedFilter ? (
                      <div className="flex flex-col items-center gap-2 py-8">
                        <EmptyState
                          title="No matching people"
                          hint={`No people match "${filterText.trim()}".`}
                          variant="plain"
                        />
                        <Button variant="secondary" size="sm" onClick={() => setFilterText('')}>
                          Clear filter
                        </Button>
                      </div>
                    ) : (
                      <EmptyState title="No people yet" />
                    )
                  }
                  virtualize
                  estimateRowHeight={44}
                />
              ) : (
                <DataList
                  rows={filteredOrganizations}
                  columns={orgColumns}
                  rowKey={(org) => org.id}
                  isLoading={organizations.isLoading}
                  error={organizations.error}
                  errorTitle="Could not load organizations"
                  onRetry={() => void organizations.refetch()}
                  onRowClick={(org) => openInspector({ kind: 'organization', id: org.id })}
                  empty={
                    normalizedFilter ? (
                      <div className="flex flex-col items-center gap-2 py-8">
                        <EmptyState
                          title="No matching organizations"
                          hint={`No organizations match "${filterText.trim()}".`}
                          variant="plain"
                        />
                        <Button variant="secondary" size="sm" onClick={() => setFilterText('')}>
                          Clear filter
                        </Button>
                      </div>
                    ) : (
                      <EmptyState title="No organizations yet" />
                    )
                  }
                  virtualize
                  estimateRowHeight={44}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {detail ? (
        <NetworkDetailDrawer
          detail={detail}
          onClose={() => {
            if (canBack) {
              back()
              return
            }
            navigate({
              kind: 'network',
              tab: detail.kind === 'person' ? 'people' : 'organizations',
            })
          }}
        />
      ) : null}
    </>
  )
}

function NetworkSegmentedTabs({
  tab,
  onSelect,
}: {
  tab: NetworkTab
  onSelect: (tab: NetworkTab) => void
}): ReactNode {
  return (
    <nav
      aria-label="Network"
      className="inline-flex items-center rounded-lg border border-border bg-secondary/70 p-0.5"
    >
      {TABS.map((option) => {
        const active = tab === option.key
        return (
          <button
            key={option.key}
            type="button"
            onClick={() => onSelect(option.key)}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'rounded-md px-3 py-1 text-xs font-medium transition-colors',
              active
                ? 'bg-card text-foreground shadow-2xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {option.label}
          </button>
        )
      })}
    </nav>
  )
}

function NetworkDetailDrawer({
  detail,
  onClose,
}: {
  detail: NetworkDetail
  onClose: () => void
}): ReactNode {
  return (
    <Drawer
      open
      direction="right"
      onOpenChange={(next) => (next ? undefined : onClose())}
    >
      <DrawerContent
        className={cn(
          'h-full max-h-full max-w-none rounded-none rounded-l-2xl text-popover-foreground sm:max-w-none',
          detail.kind === 'organization'
            ? 'min-w-[44rem] w-[min(52rem,calc(100vw-4rem))]'
            : 'min-w-[36rem] w-[min(40rem,calc(100vw-4rem))]',
        )}
        aria-describedby={undefined}
      >
        <DrawerTitle className="sr-only">Network detail</DrawerTitle>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close details"
          title="Close"
          className="absolute right-3 top-3 z-10 inline-flex size-8 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985]"
        >
          <X className="size-4" />
        </button>
        <div className="min-h-0 flex-1 overflow-y-auto py-8 pl-7 pr-12">
          {detail.kind === 'person' ? (
            <PersonDetail id={detail.id} />
          ) : (
            <OrganizationDetail id={detail.id} />
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}
