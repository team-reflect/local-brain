// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { InspectorSheetProvider } from '../components/inspector-sheet'
import { ProjectsSurface } from './projects'
import { installFakeBridge, renderWithProviders } from '../test/utils'

const NOW = new Date()
const TWO_HOURS_AGO = new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString()
const THREE_DAYS_AGO = new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString()
const NEXT_WEEK = new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

function installProjectsSummaryBridge(): void {
  installFakeBridge({
    query: (sql) => {
      if (sql.includes('from "projects"')) {
        return [
          {
            id: 'pr-house',
            name: 'House',
            summary: 'Renovation, utilities, and property upkeep.',
            status: 'active',
            kind: 'life-area',
            started_on: null,
            target_date: null,
            completed_on: null,
            notes: null,
            archived_at: null,
            created_at: THREE_DAYS_AGO,
            updated_at: TWO_HOURS_AGO,
          },
          {
            id: 'pr-old',
            name: 'Legacy Migration',
            summary: 'Completed one-off migration.',
            status: 'archived',
            kind: null,
            started_on: null,
            target_date: null,
            completed_on: '2026-01-10',
            notes: null,
            archived_at: '2026-01-11T00:00:00.000Z',
            created_at: '2025-11-01T00:00:00.000Z',
            updated_at: '2026-01-11T00:00:00.000Z',
          },
        ]
      }
      if (sql.includes('from "tasks"')) {
        return [
          {
            id: 't-gas',
            project_id: 'pr-house',
            title: 'Confirm replacement Texas Gas autopay',
            status: 'open',
            due_at: NEXT_WEEK,
            created_at: THREE_DAYS_AGO,
            updated_at: TWO_HOURS_AGO,
          },
          {
            id: 't-wait',
            project_id: 'pr-house',
            title: 'Waiting on contractor quote',
            status: 'waiting',
            due_at: null,
            created_at: THREE_DAYS_AGO,
            updated_at: TWO_HOURS_AGO,
          },
          {
            id: 't-done',
            project_id: 'pr-house',
            title: 'Paint trim',
            status: 'done',
            due_at: null,
            created_at: THREE_DAYS_AGO,
            updated_at: TWO_HOURS_AGO,
          },
        ]
      }
      if (sql.includes('from "project_interactions"')) {
        return [
          {
            project_id: 'pr-house',
            interaction_id: 'i-1',
            occurred_at: TWO_HOURS_AGO,
            occurred_day: 2,
            is_recent: 1,
          },
          {
            project_id: 'pr-house',
            interaction_id: 'i-2',
            occurred_at: THREE_DAYS_AGO,
            occurred_day: 1,
            is_recent: 1,
          },
        ]
      }
      if (sql.includes('from "project_people"')) {
        return [
          {
            project_id: 'pr-house',
            person_id: 'p-1',
            full_name: 'Ada Lovelace',
            relationship_strength: 0.9,
          },
          {
            project_id: 'pr-house',
            person_id: 'p-2',
            full_name: 'Grace Hopper',
            relationship_strength: 0.7,
          },
        ]
      }
      return []
    },
  })
}

describe('Projects overview', () => {
  it('groups projects with next tasks, contacts, counts and status filters', async () => {
    installProjectsSummaryBridge()
    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          task: (id) => <div data-testid="inspected-task">Task {id}</div>,
          person: (id) => <div data-testid="inspected-person">Person {id}</div>,
        }}
      >
        <ProjectsSurface />
      </InspectorSheetProvider>,
    )

    // Default Active filter shows House and hides archived Legacy Migration.
    expect(await screen.findByRole('heading', { name: 'House' })).toBeDefined()
    expect(screen.queryByRole('heading', { name: 'Legacy Migration' })).toBeNull()

    const houseRow = screen.getByRole('heading', { name: 'House' }).closest('article')
    expect(houseRow).not.toBeNull()
    const row = within(houseRow!)
    expect(screen.getByRole('heading', { name: /Updated (today|yesterday) 1/ })).toBeDefined()

    expect(row.getByText('Renovation, utilities, and property upkeep.')).toBeDefined()
    expect(row.getByText('2 open')).toBeDefined()
    expect(row.getByText('1 waiting')).toBeDefined()
    expect(row.getByText(/2h ago · 2 recent interactions/)).toBeDefined()
    expect(row.getByText('Confirm replacement Texas Gas autopay')).toBeDefined()
    expect(row.getByRole('button', { name: 'Inspect Ada Lovelace' })).toBeDefined()
    expect(row.getByRole('button', { name: 'Inspect Grace Hopper' })).toBeDefined()

    // Clicking the next task opens the task in the inspector sheet.
    fireEvent.click(
      row.getByRole('button', { name: 'Inspect next task: Confirm replacement Texas Gas autopay' }),
    )
    expect(await screen.findByTestId('inspected-task')).toBeDefined()
    expect(screen.getByTestId('inspected-task').textContent).toBe('Task t-gas')

    // Close the inspector and click a person avatar to inspect that person.
    fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }))
    await waitFor(() => expect(screen.queryByTestId('inspected-task')).toBeNull())

    fireEvent.click(row.getByLabelText('Inspect Ada Lovelace'))
    expect(await screen.findByTestId('inspected-person')).toBeDefined()
    expect(screen.getByTestId('inspected-person').textContent).toBe('Person p-1')

    fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }))
    await waitFor(() => expect(screen.queryByTestId('inspected-person')).toBeNull())

    // Switching filter to Archived reveals Legacy Migration and hides House.
    fireEvent.click(screen.getByRole('button', { name: /Archived/, hidden: true }))
    expect(await screen.findByRole('heading', { name: 'Legacy Migration', hidden: true })).toBeDefined()
    expect(screen.queryByRole('heading', { name: 'House', hidden: true })).toBeNull()

    // Switching filter to All reveals both projects.
    fireEvent.click(screen.getByRole('button', { name: /All/, hidden: true }))
    expect(await screen.findByRole('heading', { name: 'House', hidden: true })).toBeDefined()
    expect(screen.getByRole('heading', { name: 'Legacy Migration', hidden: true })).toBeDefined()
  })

  it('opens the full project from its title', async () => {
    installProjectsSummaryBridge()
    renderWithProviders(<ProjectsSurface />)
    fireEvent.click(await screen.findByRole('button', { name: 'House' }))
    expect(window.location.pathname).toBe('/projects/pr-house')
  })

  it('opens the New project dialog from the header action', async () => {
    installProjectsSummaryBridge()
    renderWithProviders(<ProjectsSurface />)

    await screen.findByRole('heading', { name: 'House' })
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))

    expect(await screen.findByRole('dialog', { name: 'New project' })).toBeDefined()
    await waitFor(() => expect(screen.getByLabelText('Name')).toBeDefined())
  })
})
