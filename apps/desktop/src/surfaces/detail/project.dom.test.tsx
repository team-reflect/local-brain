// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { InspectorSheetProvider, useInspector } from '../../components/inspector-sheet'
import { ProjectDetail } from './project'
import { installFakeBridge, renderWithProviders } from '../../test/utils'

interface ProjectRow {
  id: string
  name: string
  summary: string | null
  status: string
  target_date: string | null
  completed_on: string | null
  archived_at: string | null
  created_at: string
  updated_at: string
  kind: string | null
  notes: string | null
  started_on: string | null
}

const projectRow: ProjectRow = {
  id: 'pr1',
  name: 'Launch',
  summary: 'Ship the first version',
  status: 'active',
  target_date: null,
  completed_on: null,
  archived_at: null,
  created_at: '2026-06-01T00:00:00.000Z',
  updated_at: '2026-06-01T00:00:00.000Z',
  kind: null,
  notes: 'Keep launch narrow and evidence-backed.',
  started_on: null,
}

const TODAY = new Date()
const PAST_DATE = new Date(TODAY.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
const FUTURE_DUE = new Date(TODAY.getTime() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
const PAST_INTERACTION = new Date(TODAY.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString()

function installProjectBridge(overrides: Partial<ProjectRow> = {}): void {
  const row = { ...projectRow, ...overrides }
  installFakeBridge({
    query: (sql) => {
      if (sql.includes('from "projects"') && sql.includes('where "id" = ?')) {
        return [row]
      }
      if (sql.includes('from "projects"') && !sql.includes('inner join')) {
        return [row]
      }
      if (sql.includes('from "tasks"') && sql.includes('"tasks"."project_id" = ?')) {
        return [
          {
            id: 't-done-1',
            title: 'Register domain',
            status: 'done',
            dueAt: '2026-01-01',
            scheduledFor: null,
            priority: null,
          },
          {
            id: 't-done-2',
            title: 'Reserve handle',
            status: 'done',
            dueAt: '2026-01-02',
            scheduledFor: null,
            priority: null,
          },
          {
            id: 't-wait',
            title: 'Wait on legal review',
            status: 'waiting',
            dueAt: null,
            scheduledFor: null,
            priority: null,
          },
          {
            id: 't-open',
            title: 'Polish onboarding copy',
            status: 'open',
            dueAt: null,
            scheduledFor: null,
            priority: null,
          },
          {
            id: 't-due',
            title: 'Send deck',
            status: 'open',
            dueAt: FUTURE_DUE,
            scheduledFor: null,
            priority: null,
          },
          {
            id: 't-overdue',
            title: 'Confirm billing webhook',
            status: 'open',
            dueAt: PAST_DATE,
            scheduledFor: null,
            priority: null,
          },
        ]
      }
      if (sql.includes('from "people"') && sql.includes('inner join "project_people"')) {
        return [{ id: 'p1', title: 'Ada Lovelace', subtitle: 'advisor' }]
      }
      if (sql.includes('from "organizations"') && sql.includes('inner join "project_organizations"')) {
        return [{ id: 'o1', title: 'Analytical Engines', subtitle: 'partner' }]
      }
      if (sql.includes('from "documents"') && sql.includes('inner join "project_documents"')) {
        return [{ id: 'd1', title: 'Launch brief', subtitle: 'note' }]
      }
      if (sql.includes('from "interactions"') && sql.includes('inner join "project_interactions"')) {
        return [
          { id: 'i-future', title: '2027 Annual Review', subtitle: '2027-09-15T15:00:00.000Z' },
          { id: 'i-past', title: 'Kickoff call', subtitle: PAST_INTERACTION },
        ]
      }
      if (sql.includes('from "memories"') && sql.includes('inner join "memory_links"')) {
        return [
          {
            id: 'm1',
            kind: 'decision',
            claim: 'Launch should stay invite-only.',
            confidence: 0.86,
            valid_from: null,
            valid_to: null,
            promoted_from_fact_id: null,
            created_at: '2026-06-03T00:00:00.000Z',
            updated_at: '2026-06-03T00:00:00.000Z',
            archived_at: null,
          },
        ]
      }
      return []
    },
  })
}

describe('ProjectDetail action-first 2-column workspace', () => {
  it('hides empty metadata rows by default, renders populated chips, and shows active tasks sorted before collapsed completed tasks', async () => {
    installProjectBridge({ target_date: '2026-12-31' })
    renderWithProviders(<ProjectDetail id="pr1" />)

    expect(await screen.findByRole('heading', { name: 'Launch' })).toBeDefined()
    expect(screen.getByText('Ship the first version')).toBeDefined()

    // Populated Target chip is shown inline; empty Kind/Started/Completed dashes are hidden behind disclosure.
    expect(screen.getByText('2026-12-31')).toBeDefined()
    expect(screen.queryByText('—')).toBeNull()
    expect(screen.getByRole('button', { name: 'Project details' })).toBeDefined()

    // Active & waiting tasks appear in priority order: overdue -> due soonest -> open -> waiting.
    const activeSection = screen.getByRole('region', { name: 'Active tasks' })
    const activeTaskTitles = within(activeSection)
      .getAllByRole('listitem')
      .map((item) => item.textContent)
    expect(activeTaskTitles[0]).toContain('Confirm billing webhook')
    expect(activeTaskTitles[0]).toContain('Overdue')
    expect(activeTaskTitles[1]).toContain('Send deck')
    expect(activeTaskTitles[2]).toContain('Polish onboarding copy')
    expect(activeTaskTitles[3]).toContain('Wait on legal review')

    // Completed tasks are collapsed by default so they never bury active work.
    expect(screen.queryByText('Register domain')).toBeNull()
    expect(screen.queryByText('Reserve handle')).toBeNull()

    const completedToggle = screen.getByRole('button', { name: /Completed tasks/ })
    expect(completedToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(completedToggle)

    expect(await screen.findByText('Register domain')).toBeDefined()
    expect(screen.getByText('Reserve handle')).toBeDefined()
  })

  it('filters out future 2027 interactions from Recent activity and shows remembered facts & decisions', async () => {
    installProjectBridge()
    renderWithProviders(<ProjectDetail id="pr1" />)

    expect(await screen.findByText('Kickoff call')).toBeDefined()
    expect(screen.queryByText('2027 Annual Review')).toBeNull()

    expect(screen.getByText('Keep launch narrow and evidence-backed.')).toBeDefined()
    expect(screen.getByText('Launch should stay invite-only.')).toBeDefined()
  })

  it('opens tasks, people, organizations, documents, and interactions in the inspector sheet', async () => {
    installProjectBridge()
    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          task: (id) => <div data-testid="inspector-body">task:{id}</div>,
          person: (id) => <div data-testid="inspector-body">person:{id}</div>,
          organization: (id) => <div data-testid="inspector-body">organization:{id}</div>,
          document: (id) => <div data-testid="inspector-body">document:{id}</div>,
          interaction: (id) => <div data-testid="inspector-body">interaction:{id}</div>,
        }}
      >
        <ProjectDetail id="pr1" />
      </InspectorSheetProvider>,
    )

    fireEvent.click((await screen.findByText('Send deck')).closest('button')!)
    expect((await screen.findByTestId('inspector-body')).textContent).toBe('task:t-due')

    fireEvent.click(screen.getByText('Ada Lovelace').closest('button')!)
    await waitFor(() =>
      expect(screen.getByTestId('inspector-body').textContent).toBe('person:p1'),
    )

    fireEvent.click(screen.getByText('Analytical Engines').closest('button')!)
    await waitFor(() =>
      expect(screen.getByTestId('inspector-body').textContent).toBe('organization:o1'),
    )

    fireEvent.click(screen.getByText('Launch brief').closest('button')!)
    await waitFor(() =>
      expect(screen.getByTestId('inspector-body').textContent).toBe('document:d1'),
    )

    fireEvent.click(screen.getByText('Kickoff call').closest('button')!)
    await waitFor(() =>
      expect(screen.getByTestId('inspector-body').textContent).toBe('interaction:i-past'),
    )
  })

  it('opens the project-scoped Add task dialog', async () => {
    installProjectBridge()
    renderWithProviders(<ProjectDetail id="pr1" />)

    await screen.findByRole('heading', { name: 'Launch' })
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))

    const dialog = await screen.findByRole('dialog', { name: 'New task' })
    const projectSelect = within(dialog).getByLabelText<HTMLSelectElement>('Project')
    await waitFor(() => expect(projectSelect.value).toBe('pr1'))
  })

  it('switches to single-column layout when rendered inside InspectorSheet', async () => {
    installProjectBridge()
    function Trigger() {
      const { openInspector } = useInspector()
      return (
        <button type="button" onClick={() => openInspector({ kind: 'project', id: 'pr1' })}>
          Inspect launch
        </button>
      )
    }

    renderWithProviders(
      <InspectorSheetProvider renderers={{ project: (id) => <ProjectDetail id={id} /> }}>
        <Trigger />
      </InspectorSheetProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Inspect launch' }))
    await screen.findByRole('heading', { name: 'Launch' })
    const layoutGrid = document.querySelector('[data-layout="inspector"]')
    expect(layoutGrid).not.toBeNull()
    expect(layoutGrid?.className).not.toContain('lg:grid-cols-')
  })
})
