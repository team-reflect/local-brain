import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Organization, PeopleSort, Person } from '@local-brain/core'
import { ArrowUpRight, ChevronLeft, Search, X } from 'lucide-react'
import { Button } from '../../components/button'
import { NativeSelect } from '../../components/ui/native-select'
import { OrganizationDetail } from '../detail/organization'
import { PersonDetail } from '../detail/person'
import { DataList } from '../../components/data-list'
import { EmptyState } from '../../components/empty-state'
import { Input } from '../../components/ui/input'
import { useDirectoryAffiliations, useOrganizations, usePeople } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { DIRECTORY_ROW_HEIGHT, DirectoryRow } from './directory-row'
import { indexDirectory } from './directory-index'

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

/**
 * Searchable, sortable People & Organizations directory panel gated by active tab.
 * Callers key it by tab, which also clears the filter and selection.
 */
export function NetworkDirectory({
  tab,
  showPreview,
  peopleSort,
  onPeopleSortChange,
  onInspectPerson,
  onInspectOrganization,
}: {
  showPreview: boolean
  tab: 'people' | 'organizations'
  peopleSort: PeopleSort
  onPeopleSortChange: (sort: PeopleSort) => void
  onInspectPerson: (id: string) => void
  onInspectOrganization: (id: string) => void
}): ReactNode {
  const directory = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  const [selectedId, setSelectedId] = useState<string>()
  const [filterText, setFilterText] = useState('')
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

  const affiliations = useDirectoryAffiliations()
  const index = useMemo(() => indexDirectory(affiliations.data ?? []), [affiliations.data])
  const normalizedFilter = filterText.trim().toLowerCase()

  const filteredPeople = useMemo(() => {
    const rows = people.data ?? []
    if (!normalizedFilter) return rows
    return rows.filter(
      (person) =>
        matchesPersonFilter(person, normalizedFilter) ||
        index.companies.get(person.id)?.toLowerCase().includes(normalizedFilter),
    )
  }, [normalizedFilter, people.data, index])

  const filteredOrganizations = useMemo(() => {
    const rows = organizations.data ?? []
    if (!normalizedFilter) return rows
    return rows.filter((org) => matchesOrganizationFilter(org, normalizedFilter))
  }, [normalizedFilter, organizations.data])

  const query = tab === 'people' ? people : organizations
  const totalCount = query.data?.length ?? 0
  const label = tab === 'people' ? 'People' : 'Organizations'
  const rows: Array<Person | Organization> = tab === 'people' ? filteredPeople : filteredOrganizations
  const selected = rows.find((row) => row.id === selectedId)
  const current = showPreview ? (selected ?? (wide ? rows[0] : undefined)) : undefined
  const detailOnly = !wide && !!current
  const inspect = tab === 'people' ? onInspectPerson : onInspectOrganization
  const returnFocus = useRef<HTMLElement | null>(null)
  const back = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    if (detailOnly) back.current?.focus()
    else if (returnFocus.current) {
      returnFocus.current.focus()
      returnFocus.current = null
    }
  }, [detailOnly])

  return (
    <div
      ref={directory}
      data-testid="network-list-layout"
      className="lb-directory relative flex min-h-0 flex-1"
    >
      <div
        className={cn(
          'flex min-h-0 min-w-0 flex-col gap-1 px-2.5 pt-section',
          wide && showPreview ? 'w-[clamp(264px,32%,336px)] border-r border-border' : 'flex-1',
          detailOnly && 'invisible absolute inset-0',
        )}
      >
        <div className="relative mx-2 flex items-center">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3 size-4 text-muted-foreground"
          />
          <Input
            type="text"
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
            placeholder={`Find ${tab}`}
            aria-label={`Filter ${tab}`}
            className="h-8 rounded-full border-transparent bg-secondary pr-7 pl-9 text-sm shadow-none"
          />
          {filterText ? (
            <button
              type="button"
              onClick={() => setFilterText('')}
              aria-label="Clear filter"
              className="absolute right-2 inline-flex size-5 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
            >
              <X aria-hidden size={14} />
            </button>
          ) : null}
        </div>
        <div className="mx-3 flex min-h-8 items-center justify-between gap-1 pl-1 text-xs text-muted-foreground">
          <span aria-live="polite">
            {normalizedFilter
              ? `${rows.length} of ${totalCount}`
              : totalCount === 1
                ? tab === 'people'
                  ? '1 person'
                  : '1 organization'
                : `${totalCount} ${tab}`}
          </span>
          {tab === 'people' ? (
            <NativeSelect
              aria-label="Sort people"
              value={peopleSort}
              onChange={(event) => {
                const sort = PEOPLE_SORTS.find(({ key }) => key === event.target.value)
                if (sort) onPeopleSortChange(sort.key)
              }}
              className="h-8 w-auto border-0 bg-transparent px-1 py-0 text-right text-xs font-medium text-primary shadow-none"
            >
              {PEOPLE_SORTS.map(({ key, label }) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          ) : null}
        </div>
        <div
          className="min-h-0 flex-1"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const target = event.target
            if (!(target instanceof HTMLElement) || !target.hasAttribute('aria-rowindex')) return
            event.preventDefault()
            const next =
              event.key === 'ArrowDown' ? target.nextElementSibling : target.previousElementSibling
            if (!(next instanceof HTMLElement)) return
            next.focus()
            if (wide && showPreview) next.click()
          }}
        >
          <DataList<Person | Organization>
            rows={rows}
            columns={[
              {
                key: 'record',
                header: label,
                render: (row) => (
                  <DirectoryRow
                    row={row}
                    selected={current?.id === row.id}
                    company={index.companies.get(row.id)}
                    peopleCount={affiliations.data ? (index.members.get(row.id)?.size ?? 0) : undefined}
                  />
                ),
              },
            ]}
            rowKey={(row) => row.id}
            isLoading={query.isLoading}
            error={query.error}
            errorTitle={`Could not load ${tab}`}
            onRetry={() => void query.refetch()}
            onRowClick={(row) => {
              if (!showPreview) return inspect(row.id)
              if (!wide) {
                returnFocus.current =
                  directory.current?.querySelector(`[data-index="${rows.indexOf(row)}"]`) ?? null
              }
              setSelectedId(row.id)
            }}
            empty={
              normalizedFilter ? (
                <div className="flex flex-col items-center gap-2 py-8">
                  <EmptyState
                    title={`No matching ${tab}`}
                    hint={`No ${tab} match "${filterText.trim()}".`}
                    variant="plain"
                  />
                  <Button variant="secondary" size="sm" onClick={() => setFilterText('')}>
                    Clear filter
                  </Button>
                </div>
              ) : (
                <EmptyState title={`No ${tab} yet`} />
              )
            }
            virtualize
            estimateRowHeight={DIRECTORY_ROW_HEIGHT}
          />
        </div>
      </div>
      {current ? (
        <section
          key={current.id}
          aria-label="Selected record"
          className="relative min-w-0 flex-1 overflow-auto overscroll-contain px-[var(--gutter)] py-section"
        >
          {!wide ? (
            <button
              ref={back}
              type="button"
              className="mb-3 flex items-center gap-1 rounded text-sm text-primary"
              onClick={() => setSelectedId(undefined)}
            >
              <ChevronLeft aria-hidden size={16} /> {label}
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Open inspector"
            title="Open inspector"
            className="absolute top-section right-[var(--gutter)] grid size-8 place-items-center rounded-full bg-secondary hover:bg-foreground/10"
            onClick={() => inspect(current.id)}
          >
            <ArrowUpRight size={17} />
          </button>
          {tab === 'people' ? (
            <PersonDetail id={current.id} colleagues={index.colleagues} />
          ) : (
            <OrganizationDetail id={current.id} />
          )}
        </section>
      ) : null}
    </div>
  )
}
