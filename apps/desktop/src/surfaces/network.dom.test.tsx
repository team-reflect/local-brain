// @vitest-environment jsdom
import { useState, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { InspectorSheetProvider } from '../components/inspector-sheet'
import { installFakeBridge, renderWithProviders } from '../test/utils'
import { NetworkSurface } from './network'

Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
  configurable: true,
  get: () => 1024,
})
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get: () => 768,
})
Element.prototype.getBoundingClientRect = () => ({
  width: 1024,
  height: 768,
  top: 0,
  left: 0,
  right: 1024,
  bottom: 768,
  x: 0,
  y: 0,
  toJSON: () => ({}),
})

const PEOPLE_ROWS = [
  {
    id: 'p-alice',
    fullName: 'Alice Vance',
    preferredName: 'Alice',
    headline: 'Co-founder at Northwind',
    summary: null,
    primaryEmail: 'alice@northwind.example',
    primaryPhone: null,
    location: 'San Francisco',
    city: null,
    region: null,
    country: null,
    timezone: null,
    linkedinUrl: null,
    website: null,
    isSelf: 0,
    importantDatesJson: null,
    notes: null,
    currentOrganizationId: null,
    currentTitle: 'Co-founder',
    currentDepartment: null,
    roleFamily: null,
    seniority: null,
    lastInteractionAt: '2026-06-15T12:00:00.000Z',
    relationshipStrength: 5,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-06-15T00:00:00.000Z',
    archivedAt: null,
  },
  {
    id: 'p-aadil',
    fullName: 'Aadil Razvi',
    preferredName: null,
    headline: null,
    summary: null,
    primaryEmail: 'aadil@example.com',
    primaryPhone: null,
    location: null,
    city: null,
    region: null,
    country: null,
    timezone: null,
    linkedinUrl: null,
    website: null,
    isSelf: 0,
    importantDatesJson: null,
    notes: null,
    currentOrganizationId: null,
    currentTitle: null,
    currentDepartment: null,
    roleFamily: null,
    seniority: null,
    lastInteractionAt: null,
    relationshipStrength: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    archivedAt: null,
  },
]

const ORG_ROWS = [
  {
    id: 'org-1',
    name: 'Northwind Labs',
    kind: 'company',
    domain: 'northwind.example',
    headline: 'Local-first research studio',
    summary: null,
    website: null,
    industry: null,
    location: null,
    hqCity: null,
    hqRegion: null,
    hqCountry: null,
    notes: null,
    createdAt: '2026-06-21T00:00:00.000Z',
    updatedAt: '2026-06-21T00:00:00.000Z',
    archivedAt: null,
  },
  {
    id: 'org-2',
    name: 'Quiet Studio',
    kind: 'company',
    domain: null,
    headline: null,
    summary: null,
    website: null,
    industry: null,
    location: null,
    hqCity: null,
    hqRegion: null,
    hqCountry: null,
    notes: null,
    createdAt: '2026-06-21T00:00:00.000Z',
    updatedAt: '2026-06-21T00:00:00.000Z',
    archivedAt: null,
  },
]

type NetworkProps = Parameters<typeof NetworkSurface>[0]

/** Swap props on one mounted surface, as RouteContent does between Network routes. */
function NetworkRoutes({ steps }: { steps: Record<string, NetworkProps> }): ReactNode {
  const [props, setProps] = useState<NetworkProps>({ tab: 'people' })
  return (
    <>
      {Object.entries(steps).map(([label, next]) => (
        <button key={label} type="button" onClick={() => setProps(next)}>
          {label}
        </button>
      ))}
      <NetworkSurface {...props} />
    </>
  )
}

describe('NetworkSurface', () => {
  it('keeps the filter while a person route is open and clears it on a tab change', async () => {
    installFakeBridge({
      query: (sql) =>
        sql.includes('from "people"')
          ? PEOPLE_ROWS
          : sql.includes('from "organizations"')
            ? ORG_ROWS
            : [],
    })
    renderWithProviders(
      <NetworkRoutes
        steps={{
          'Go to person': { tab: 'people', detail: { kind: 'person', id: 'p-alice' } },
          'Go to people': { tab: 'people' },
          'Go to organizations': { tab: 'organizations' },
        }}
      />,
    )
    const go = (name: string): void => {
      fireEvent.click(screen.getByText(name))
    }
    const filter = (tab: string): HTMLInputElement =>
      screen.getByLabelText<HTMLInputElement>(`Filter ${tab}`)

    await screen.findByText('Alice Vance')
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort people' }), {
      target: { value: 'name' },
    })
    fireEvent.change(filter('people'), { target: { value: 'northwind' } })

    go('Go to person')
    expect(filter('people').value).toBe('northwind')
    go('Go to people')
    expect(filter('people').value).toBe('northwind')

    go('Go to organizations')
    expect(filter('organizations').value).toBe('')
    expect(await screen.findByText('Quiet Studio')).toBeDefined()

    // The sort order is a surface preference, so it outlives the filter.
    go('Go to people')
    expect(filter('people').value).toBe('')
    expect(screen.getByLabelText<HTMLSelectElement>('Sort people').value).toBe('name')
  })

  it('renders horizontal segmented tabs in the header and gives graph full-bleed width', async () => {
    installFakeBridge({ queryRows: [] })

    const { container } = renderWithProviders(<NetworkSurface tab="graph" />)

    expect(await screen.findByText('Nothing to graph yet')).toBeDefined()
    const nav = screen.getByRole('navigation', { name: 'Network' })
    expect(nav.closest('header')).not.toBeNull()
    expect(nav.className).not.toContain('absolute')
    expect(nav.className).not.toContain('border-l')
    expect(within(nav).getByRole('button', { name: 'Graph' }).getAttribute('aria-current')).toBe(
      'page',
    )

    const graphLayout = container.querySelector('[data-testid="network-graph-layout"]')
    expect(graphLayout).not.toBeNull()
    expect(graphLayout?.className).toContain('overflow-hidden')
    expect(graphLayout?.className).toContain('h-full')
    expect(graphLayout?.className).toContain('min-h-0')
    expect(container.querySelector('[data-testid="network-list-layout"]')).toBeNull()
  })

  it('uses full width for people directory with strength sort default, quick filter, and inspector slide-over', async () => {
    const queries: string[] = []
    installFakeBridge({
      query: (sql) => {
        queries.push(sql)
        if (sql.includes('from "people"')) return PEOPLE_ROWS
        return []
      },
    })

    const { container } = renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          person: (id) => <div data-testid="inspector-person">Person dossier {id}</div>,
        }}
      >
        <NetworkSurface tab="people" />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('Alice Vance')).toBeDefined()
    expect(container.querySelector('[data-testid="network-list-layout"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="network-graph-layout"]')).toBeNull()

    const sort = screen.getByRole('combobox', { name: 'Sort people' }) as HTMLSelectElement
    expect(sort.value).toBe('strength')
    expect(queries.some((sql) => sql.includes('relationship_strength'))).toBe(true)
    expect(screen.queryByText('—')).toBeNull()
    fireEvent.change(sort, { target: { value: 'name' } })
    await waitFor(() => expect(sort.value).toBe('name'))
    await screen.findByText('Alice Vance')

    // Live quick-filter narrows the directory cleanly.
    const filterInput = screen.getByRole('textbox', { name: 'Filter people' })
    fireEvent.change(filterInput, { target: { value: 'northwind' } })
    expect(screen.getByText('Alice Vance')).toBeDefined()
    expect(screen.queryByText('Aadil Razvi')).toBeNull()

    const row = screen.getByText('Alice Vance').closest('[role=row]')
    if (!(row instanceof HTMLElement)) throw new Error('Missing virtual row')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(await screen.findByRole('img', { name: 'Relationship strength 5 of 5' })).toBeDefined()
    fireEvent.click(within(screen.getByRole('region', { name: 'Selected record' })).getByRole('button', { name: 'People' }))
    expect(document.activeElement).toBe(row)
    expect(filterInput.getAttribute('value')).toBe('northwind')
    fireEvent.click(row)
    fireEvent.click(screen.getByRole('button', { name: 'Open inspector' }))
    expect(await screen.findByTestId('inspector-person')).toBeDefined()
    expect(screen.getByText('Person dossier p-alice')).toBeDefined()
  })

  it('previews a selection in a wide directory and opens the inspector for that record', async () => {
    const OriginalObserver = globalThis.ResizeObserver
    class WideDirectory extends OriginalObserver {
      constructor(private readonly onResize: ResizeObserverCallback) {
        super(onResize)
      }

      override observe(element: Element): void {
        if (element.getAttribute('data-testid') === 'network-list-layout') {
          this.onResize([{
            target: element,
            contentRect: element.getBoundingClientRect(),
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
          }], this)
        }
      }
    }
    vi.stubGlobal('ResizeObserver', WideDirectory)
    try {
      installFakeBridge({
        query: (sql, params) => {
          if (!sql.includes('from "people"')) return []
          const match = PEOPLE_ROWS.find((row) => params.includes(row.id))
          return match ? [match] : PEOPLE_ROWS
        },
      })
      const { unmount } = renderWithProviders(
        <InspectorSheetProvider renderers={{ person: (id) => <div>Inspector {id}</div> }}>
          <NetworkSurface tab="people" />
        </InspectorSheetProvider>,
      )
      const list = within(await screen.findByRole('table'))
      expect(list.getByText('Alice Vance').closest('[aria-current]')).toBeTruthy()
      fireEvent.keyDown(list.getByText('Alice Vance').closest('[role=row]')!, { key: 'ArrowDown' })
      expect(list.getByText('Aadil Razvi').closest('[aria-current]')).toBeTruthy()
      const preview = within(screen.getByRole('region', { name: 'Selected record' }))
      expect(await preview.findByRole('heading', { name: 'Aadil Razvi' })).toBeDefined()
      fireEvent.click(preview.getByRole('button', { name: 'Open inspector' }))
      expect(await screen.findByText('Inspector p-aadil')).toBeDefined()
      unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('filters organizations by domain and opens the selected profile and inspector', async () => {
    installFakeBridge({
      query: (sql) => {
        if (sql.includes('from "affiliations"')) {
          return [
            { person_id: 'p1', organization_id: 'org-1', is_current: 1 },
            { person_id: 'p1', organization_id: 'org-1', is_current: 0 },
          ]
        }
        return sql.includes('from "organizations"') ? ORG_ROWS : []
      },
    })

    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          organization: (id) => <div data-testid="inspector-org">Org dossier {id}</div>,
        }}
      >
        <NetworkSurface tab="organizations" />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByRole('columnheader', { name: 'Organizations' })).toBeDefined()
    expect(screen.getByText('northwind.example')).toBeDefined()
    expect(await screen.findByText('1 person')).toBeDefined()
    expect(screen.queryByText('—')).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Kind' })).toBeNull()

    // Filter by domain
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter organizations' }), {
      target: { value: 'northwind.example' },
    })
    expect(screen.getByText('Northwind Labs')).toBeDefined()
    expect(screen.queryByText('Quiet Studio')).toBeNull()

    fireEvent.click(screen.getByText('Northwind Labs'))
    const detail = within(screen.getByRole('region', { name: 'Selected record' }))
    expect(await detail.findByText('Local-first research studio')).toBeDefined()
    fireEvent.click(detail.getByRole('button', { name: 'Open inspector' }))
    expect(await screen.findByTestId('inspector-org')).toBeDefined()
    expect(screen.getByText('Org dossier org-1')).toBeDefined()
  })

  it('renders the graph empty state without a panel background or border', async () => {
    installFakeBridge({ queryRows: [] })

    renderWithProviders(<NetworkSurface tab="graph" />)

    const emptyTitle = await screen.findByText('Nothing to graph yet')
    const emptyState = emptyTitle.parentElement
    expect(emptyState).not.toBeNull()
    expect(emptyState?.className).not.toContain('border')
    expect(emptyState?.className).not.toContain('bg-secondary')
  })

  it('sizes person and organization detail sheets for their content density', () => {
    installFakeBridge({ queryRows: [] })

    const person = renderWithProviders(
      <NetworkSurface tab="people" detail={{ kind: 'person', id: 'p1' }} />,
    )
    const personDrawer = document.querySelector('[data-slot="drawer-content"]')

    expect(personDrawer).not.toBeNull()
    expect(personDrawer?.className).toContain('min-w-[36rem]')
    expect(personDrawer?.className).toContain('w-[min(40rem,calc(100vw-4rem))]')

    person.unmount()

    renderWithProviders(
      <NetworkSurface tab="organizations" detail={{ kind: 'organization', id: 'org1' }} />,
    )
    const organizationDrawer = document.querySelector('[data-slot="drawer-content"]')

    expect(organizationDrawer).not.toBeNull()
    expect(organizationDrawer?.className).toContain('min-w-[44rem]')
    expect(organizationDrawer?.className).toContain('w-[min(52rem,calc(100vw-4rem))]')
  })
})
