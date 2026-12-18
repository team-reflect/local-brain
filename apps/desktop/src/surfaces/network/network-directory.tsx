import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Organization, PeopleSort, Person } from '@local-brain/core'
import { ArrowUpRight, Search, X } from 'lucide-react'
import { Button } from '../../components/button'
import { InitialsAvatar } from '../../components/detail-fields'
import { OrganizationDetail } from '../detail/organization'
import { PersonDetail } from '../detail/person'
import { DataList } from '../../components/data-list'
import { EmptyState } from '../../components/empty-state'
import { Input } from '../../components/ui/input'
import { useOrganizations, usePeople } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { ORGANIZATION_COLUMNS, PEOPLE_COLUMNS } from './network-columns'

const PEOPLE_SORTS: ReadonlyArray<{ key: PeopleSort; label: string }> = [
  { key: 'strength', label: 'Closest' },
  { key: 'recent', label: 'Recently seen' },
  { key: 'name', label: 'A–Z' },
]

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

/** Searchable, sortable People & Organizations directory panel gated by active tab. */
export function NetworkDirectory({
  tab,
  showPreview,
  filterText,
  onFilterTextChange,
  peopleSort,
  onPeopleSortChange,
  onInspectPerson,
  onInspectOrganization,
}: {
  showPreview: boolean
  tab: 'people' | 'organizations'
  filterText: string
  onFilterTextChange: (value: string) => void
  peopleSort: PeopleSort
  onPeopleSortChange: (sort: PeopleSort) => void
  onInspectPerson: (id: string) => void
  onInspectOrganization: (id: string) => void
}): ReactNode {
  const directory = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  const [selectedId, setSelectedId] = useState<string>()
  useLayoutEffect(() => {
    const element = directory.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWide(entry.contentRect.width >= 760)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const people = usePeople({ sort: peopleSort }, tab === 'people')
  const organizations = useOrganizations(tab === 'organizations')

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

  const totalCount =
    tab === 'people' ? (people.data?.length ?? 0) : (organizations.data?.length ?? 0)
  const visibleCount =
    tab === 'people' ? filteredPeople.length : filteredOrganizations.length

  const rows = tab === 'people' ? filteredPeople : filteredOrganizations
  const current = rows.find((row) => row.id === selectedId) ?? rows[0]
  const split = wide && showPreview
  const compactColumns = [{
    key: 'record',
    header: tab === 'people' ? 'People' : 'Organizations',
    render: (row: Person | Organization) => {
      const name = 'fullName' in row ? row.fullName : row.name
      const subtitle = row.headline ?? ('fullName' in row ? row.currentTitle : row.domain)
      return (
        <div
          className="flex min-w-0 items-center gap-2.5"
          aria-current={row.id === current?.id ? 'true' : undefined}
        >
          <InitialsAvatar name={name} className="size-9" />
          <div className="min-w-0">
            <div className="truncate font-medium">{name}</div>
            {subtitle ? <div className="truncate text-xs text-muted-foreground">{subtitle}</div> : null}
          </div>
        </div>
      )
    },
  }]

  return (
    <div
      ref={directory}
      data-testid="network-list-layout"
      className={cn('flex min-h-0 flex-1', split && 'lb-directory')}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="relative flex min-w-[12rem] max-w-sm flex-1 items-center">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
            />
            <Input
              type="text"
              value={filterText}
              onChange={(event) => onFilterTextChange(event.target.value)}
              placeholder={
                split ? (tab === 'people' ? 'Find people' : 'Find organizations')
                : tab === 'people'
                  ? 'Filter people by name, headline, or email…'
                  : 'Filter organizations by name, headline, or domain…'
              }
              aria-label={tab === 'people' ? 'Filter people' : 'Filter organizations'}
              className="h-9 rounded-full pr-7 pl-8 text-[13px]"
            />
            {filterText ? (
              <button
                type="button"
                onClick={() => onFilterTextChange('')}
                aria-label="Clear filter"
                className="absolute right-2 inline-flex size-4 items-center justify-center rounded text-muted-foreground hover:text-foreground"
              >
                <X aria-hidden className="size-3" />
              </button>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {!split && totalCount > 0 ? (
              <span className="tabular-nums font-mono text-[11px] text-muted-foreground">
                {normalizedFilter
                  ? `${visibleCount} of ${totalCount}`
                  : `${totalCount} ${tab === 'people' ? (totalCount === 1 ? 'person' : 'people') : totalCount === 1 ? 'organization' : 'organizations'}`}
              </span>
            ) : null}

            {tab === 'people' ? (
              <div
                role="group"
                aria-label="Sort people"
                className="lb-segmented-track"
              >
                {PEOPLE_SORTS.map((option) => {
                  const active = peopleSort === option.key
                  return (
                    <button
                      key={option.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onPeopleSortChange(option.key)}
                      className={cn(
                        'lb-segmented-item px-2 py-1 text-xs font-medium',
                        active
                          ? 'lb-segmented-item-active'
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
              columns={split ? compactColumns : PEOPLE_COLUMNS}
              rowKey={(person) => person.id}
              isLoading={people.isLoading}
              error={people.error}
              errorTitle="Could not load people"
              onRetry={() => void people.refetch()}
              onRowClick={(person) => split ? setSelectedId(person.id) : onInspectPerson(person.id)}
              empty={
                normalizedFilter ? (
                  <div className="flex flex-col items-center gap-2 py-8">
                    <EmptyState
                      title="No matching people"
                      hint={`No people match "${filterText.trim()}".`}
                      variant="plain"
                    />
                    <Button variant="secondary" size="sm" onClick={() => onFilterTextChange('')}>
                      Clear filter
                    </Button>
                  </div>
                ) : (
                  <EmptyState title="No people yet" />
                )
              }
              virtualize
              estimateRowHeight={split ? 60 : 44}
            />
          ) : (
            <DataList
              rows={filteredOrganizations}
              columns={split ? compactColumns : ORGANIZATION_COLUMNS}
              rowKey={(org) => org.id}
              isLoading={organizations.isLoading}
              error={organizations.error}
              errorTitle="Could not load organizations"
              onRetry={() => void organizations.refetch()}
              onRowClick={(org) => split ? setSelectedId(org.id) : onInspectOrganization(org.id)}
              empty={
                normalizedFilter ? (
                  <div className="flex flex-col items-center gap-2 py-8">
                    <EmptyState
                      title="No matching organizations"
                      hint={`No organizations match "${filterText.trim()}".`}
                      variant="plain"
                    />
                    <Button variant="secondary" size="sm" onClick={() => onFilterTextChange('')}>
                      Clear filter
                    </Button>
                  </div>
                ) : (
                  <EmptyState title="No organizations yet" />
                )
              }
              virtualize
              estimateRowHeight={split ? 60 : 44}
            />
          )}
        </div>
      </div>
      {split && current ? (
        <section
          key={current.id}
          aria-label="Selected record"
          className="min-w-0 flex-[2.3] overflow-auto overscroll-contain py-5 pr-6 pl-5"
        >
          <button
            type="button"
            aria-label="Open inspector"
            title="Open inspector"
            className="float-right ml-3 grid size-8 place-items-center rounded-full bg-secondary hover:bg-foreground/10"
            onClick={() => tab === 'people' ? onInspectPerson(current.id) : onInspectOrganization(current.id)}
          >
            <ArrowUpRight size={17} />
          </button>
          {tab === 'people' ? <PersonDetail id={current.id} /> : <OrganizationDetail id={current.id} />}
        </section>
      ) : null}
    </div>
  )
}
