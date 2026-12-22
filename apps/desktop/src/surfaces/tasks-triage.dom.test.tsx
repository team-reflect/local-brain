// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { localDateString } from '@local-brain/core'
import { InspectorSheetProvider } from '../components/inspector-sheet'
import { RouteContent } from '../components/route-content'
import { useRouter } from '../routing/router'
import { TasksSurface } from './tasks'
import { addDaysToIsoDate } from '../lib/task-utils'
import { rawTaskRow, type RawTaskRow } from '../test/task-completion-fixtures'
import { installFakeBridge, renderWithProviders } from '../test/utils'

const RECENT_ISO = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
const STALE_ISO = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString()

interface ProjectFixture {
  id: string
  name: string
  status: string
  kind: string | null
  summary: string | null
  notes: string | null
  started_on: string | null
  target_date: string | null
  completed_on: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
}

function projectRow(id: string, name: string, status = 'active'): ProjectFixture {
  return {
    id,
    name,
    status,
    kind: null,
    summary: null,
    notes: null,
    started_on: null,
    target_date: null,
    completed_on: null,
    created_at: RECENT_ISO,
    updated_at: RECENT_ISO,
    archived_at: null,
  }
}

interface TriageWrite {
  sql: string
  params: unknown[]
}

function installTriageBridge({
  tasks,
  projects = [],
}: {
  tasks: RawTaskRow[]
  projects?: ProjectFixture[]
}): TriageWrite[] {
  const writes: TriageWrite[] = []
  const mutableTasks = tasks.map((task) => ({ ...task }))
  const projectMap = new Map(projects.map((p) => [p.id, p.name]))

  installFakeBridge({
    query: (sql) => {
      if (sql.includes('from "tasks"')) {
        return mutableTasks.map((task) => ({
          ...task,
          project_name: task.project_id ? (projectMap.get(task.project_id) ?? null) : null,
        }))
      }
      if (sql.includes('from "task_people"')) {
        return [{ task_id: 't-active', person_id: 'p1', person_name: 'Samir Patel' }]
      }
      if (sql.includes('from "projects"')) return projects
      return []
    },
    respond: (command, args) => {
      if (command !== 'db_execute') return undefined
      const sql = String(args['sql'] ?? '')
      if (sql.includes('content_chunks')) return undefined
      const params = (args['params'] as unknown[]) ?? []
      writes.push({ sql, params })

      if (sql.includes('update "tasks"')) {
        const nextVal = params[0]
        if (sql.includes('"due_at" = ?') && typeof nextVal === 'string') {
          const targetId = params.at(-1)
          const row = mutableTasks.find((task) => task.id === targetId)
          if (row) {
            row.due_at = nextVal
            row.updated_at = RECENT_ISO
          }
        } else if (typeof nextVal === 'string') {
          if (sql.includes('where "id" in')) {
            const targetIds = new Set(params.filter((param): param is string => typeof param === 'string'))
            for (const row of mutableTasks) {
              if (targetIds.has(row.id)) {
                row.status = nextVal
                row.updated_at = RECENT_ISO
              }
            }
          } else {
            const targetId = params.at(-1)
            const row = mutableTasks.find((task) => task.id === targetId)
            if (row) {
              row.status = nextVal
              row.updated_at = RECENT_ISO
            }
          }
        }
      }
      return 1
    },
  })

  return writes
}

function RoutedTasks() {
  const { route, navigate } = useRouter()
  return (
    <>
      <button onClick={() => navigate({ kind: 'tasks' })}>Sidebar tasks</button>
      <button onClick={() => navigate({ kind: 'tasks', view: 'stale' })}>Stale pill</button>
      <RouteContent route={route} />
    </>
  )
}

function selectedView(): string | undefined {
  return within(screen.getByRole('group', { name: 'Task views' }))
    .getAllByRole('button')
    .find((button) => button.getAttribute('aria-pressed') === 'true')
    ?.textContent ?? undefined
}

describe('TasksSurface triage & filters', () => {
  it('keeps the selected view and the route in step', async () => {
    window.history.replaceState(null, '', '/tasks')
    installTriageBridge({ tasks: [] })
    renderWithProviders(<RoutedTasks />)
    await screen.findByText('No tasks yet')

    fireEvent.click(screen.getByText('Stale pill'))
    expect(selectedView()).toMatch(/^Stale/)
    fireEvent.click(screen.getByRole('button', { name: /^Active/ }))
    expect(selectedView()).toMatch(/^Active/)
    expect(window.location.search).toBe('')
    fireEvent.click(screen.getByText('Stale pill'))
    expect(selectedView()).toMatch(/^Stale/)

    fireEvent.click(screen.getByText('Sidebar tasks'))
    expect(selectedView()).toMatch(/^Active/)
    fireEvent.click(screen.getByRole('button', { name: /^Waiting/ }))
    expect(window.location.search).toBe('?view=waiting')
  })

  it('filters by Active, Waiting, Stale (>30d), Completed, and the project picker', async () => {
    installTriageBridge({
      projects: [projectRow('proj-house', 'House'), projectRow('proj-finance', 'Finance')],
      tasks: [
        rawTaskRow({
          id: 't-active',
          title: 'Book plumber',
          status: 'open',
          project_id: 'proj-house',
          updated_at: RECENT_ISO,
        }),
        rawTaskRow({
          id: 't-waiting',
          title: 'Waiting on CPA quote',
          status: 'waiting',
          project_id: 'proj-finance',
          updated_at: RECENT_ISO,
        }),
        rawTaskRow({
          id: 't-stale',
          title: 'Organize garage shelves',
          status: 'open',
          project_id: null,
          due_at: null,
          updated_at: STALE_ISO,
        }),
        rawTaskRow({
          id: 't-dated-old',
          title: 'Annual insurance renewal',
          status: 'open',
          project_id: 'proj-finance',
          due_at: '2026-12-15',
          updated_at: STALE_ISO,
        }),
        rawTaskRow({
          id: 't-done',
          title: 'Renew passport',
          status: 'done',
          project_id: null,
          updated_at: RECENT_ISO,
        }),
      ],
    })

    renderWithProviders(<TasksSurface />)

    expect(await screen.findByText('Book plumber')).not.toBeNull()
    expect(screen.getByText('Waiting on CPA quote')).not.toBeNull()
    expect(screen.getByText('Organize garage shelves')).not.toBeNull()
    expect(screen.queryByText('Renew passport')).toBeNull()

    // Assignee column is removed; Status column is hidden outside All view.
    expect(screen.queryByRole('columnheader', { name: 'Assignee' })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Status' })).toBeNull()
    expect(await screen.findByRole('button', { name: 'Open Samir Patel' })).not.toBeNull()
    expect(screen.getByText('Book plumber').closest('td')?.textContent).toContain('House')

    fireEvent.click(screen.getByRole('button', { name: 'Waiting' }))
    expect(screen.getByText('Waiting on CPA quote')).not.toBeNull()
    expect(screen.queryByText('Book plumber')).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Status' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Stale (>30d)' }))
    expect(screen.getByText('Organize garage shelves')).not.toBeNull()
    expect(screen.queryByText('Annual insurance renewal')).toBeNull()
    expect(screen.queryByText('Book plumber')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Completed' }))
    expect(screen.getByText('Renew passport')).not.toBeNull()
    expect(screen.queryByText('Organize garage shelves')).toBeNull()

    // Status column appears only in All view.
    const viewsGroup = screen.getByRole('group', { name: 'Task views' })
    fireEvent.click(within(viewsGroup).getByRole('button', { name: 'All' }))
    expect(screen.getByRole('columnheader', { name: 'Status' })).not.toBeNull()

    fireEvent.click(within(viewsGroup).getByRole('button', { name: 'Active' }))
    const picker = screen.getByRole('combobox', { name: 'Filter by project' })
    fireEvent.change(picker, {
      target: { value: within(picker).getByRole<HTMLOptionElement>('option', { name: 'House' }).value },
    })
    expect(screen.getByText('Book plumber')).not.toBeNull()
    expect(screen.queryByText('Waiting on CPA quote')).toBeNull()

    fireEvent.change(picker, {
      target: { value: within(picker).getByRole<HTMLOptionElement>('option', { name: 'No project' }).value },
    })
    expect(screen.getByText('Organize garage shelves')).not.toBeNull()
    expect(screen.queryByText('Book plumber')).toBeNull()
  })

  it('groups Active tasks into Due Soon, Upcoming, No Due Date, and collapsible Overdue Backlog', async () => {
    const today = localDateString()
    const tomorrow = addDaysToIsoDate(today, 1)
    const nextMonth = addDaysToIsoDate(today, 25)
    const pastOverdue = addDaysToIsoDate(today, -35)

    installTriageBridge({
      projects: [projectRow('proj-house', 'House')],
      tasks: [
        rawTaskRow({
          id: 't-soon',
          title: 'Confirm walkthrough',
          project_id: 'proj-house',
          due_at: tomorrow,
          updated_at: RECENT_ISO,
        }),
        rawTaskRow({
          id: 't-upcoming',
          title: 'File quarterly estimate',
          due_at: nextMonth,
          updated_at: RECENT_ISO,
        }),
        rawTaskRow({
          id: 't-undated',
          title: 'Draft holiday card list',
          due_at: null,
          updated_at: RECENT_ISO,
        }),
        rawTaskRow({
          id: 't-overdue',
          title: 'Old overdue errand',
          due_at: pastOverdue,
          updated_at: RECENT_ISO,
        }),
      ],
    })

    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          task: (id) => <div data-testid="inspected-task">{id}</div>,
        }}
      >
        <TasksSurface />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByRole('region', { name: 'Due soon' })).not.toBeNull()
    expect(screen.getByRole('region', { name: 'Upcoming' })).not.toBeNull()
    expect(screen.getByRole('region', { name: 'No due date' })).not.toBeNull()
    expect(screen.getByRole('region', { name: 'Overdue' })).not.toBeNull()

    expect(screen.getAllByText('Tomorrow')).toHaveLength(1)
    const upcoming = screen.getByRole('button', { name: /Upcoming/ })
    fireEvent.click(upcoming)
    expect(upcoming.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(upcoming)
    const overdueToggle = screen.getByRole('button', { name: 'Overdue 1' })
    expect(overdueToggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(overdueToggle)
    expect(overdueToggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Old overdue errand')).toBeNull()

    // Clicking a task row opens the slide-over inspector without leaving Tasks.
    fireEvent.click(screen.getByText('Confirm walkthrough'))
    expect(await screen.findByTestId('inspected-task')).not.toBeNull()
    expect(screen.getByTestId('inspected-task').textContent).toBe('t-soon')
  })

  it('supports quick Snooze +7d action from a task row', async () => {
    const today = localDateString()
    const expectedSnooze = addDaysToIsoDate(today, 7)
    const writes = installTriageBridge({
      tasks: [
        rawTaskRow({
          id: 't-snooze',
          title: 'Call insurance broker',
          status: 'open',
          due_at: null,
          updated_at: RECENT_ISO,
        }),
      ],
    })

    renderWithProviders(<TasksSurface />)

    fireEvent.click(await screen.findByRole('button', { name: 'Snooze Call insurance broker +7d' }))

    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]?.sql).toContain('update "tasks"')
    expect(writes[0]?.params).toContain(expectedSnooze)
    expect(writes[0]?.params).toContain('t-snooze')
  })

  it('supports bulk cancelling stale tasks through a confirmation dialog', async () => {
    const writes = installTriageBridge({
      tasks: [
        rawTaskRow({
          id: 'stale-1',
          title: 'Clean attic boxes',
          status: 'open',
          due_at: null,
          updated_at: STALE_ISO,
        }),
        rawTaskRow({
          id: 'stale-2',
          title: 'Research solar quotes',
          status: 'waiting',
          due_at: null,
          updated_at: STALE_ISO,
        }),
        rawTaskRow({
          id: 'fresh-1',
          title: 'Pay electric bill',
          status: 'open',
          due_at: null,
          updated_at: RECENT_ISO,
        }),
      ],
    })

    renderWithProviders(<TasksSurface initialView="stale" />)

    expect(await screen.findByText('Clean attic boxes')).not.toBeNull()
    expect(screen.getByText('Research solar quotes')).not.toBeNull()
    expect(screen.queryByText('Pay electric bill')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel all stale' }))

    expect(await screen.findByRole('dialog', { name: 'Cancel stale tasks' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel 2 stale tasks' }))

    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]?.sql).toContain('update "tasks"')
    expect(writes[0]?.params).toContain('cancelled')
    expect(writes[0]?.params).toContain('stale-1')
    expect(writes[0]?.params).toContain('stale-2')

    expect(await screen.findByText('No stale (>30d) tasks')).not.toBeNull()
  })

  it('supports quick inline cancellation from a task row', async () => {
    const writes = installTriageBridge({
      tasks: [
        rawTaskRow({
          id: 't-inline',
          title: 'Follow up on warranty claim',
          status: 'open',
          updated_at: RECENT_ISO,
        }),
      ],
    })

    renderWithProviders(<TasksSurface />)

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel Follow up on warranty claim' }))

    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]?.params).toContain('cancelled')
    expect(writes[0]?.params).toContain('t-inline')
    expect(await screen.findByText('No active tasks')).not.toBeNull()
  })
})
