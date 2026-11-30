// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { TasksSurface } from './tasks'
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

  installFakeBridge({
    query: (sql) => {
      if (sql.includes('from "tasks"')) return mutableTasks.map((task) => ({ ...task }))
      if (sql.includes('from "projects"')) return projects
      return []
    },
    respond: (command, args) => {
      if (command !== 'db_execute') return undefined
      const sql = String(args['sql'] ?? '')
      const params = (args['params'] as unknown[]) ?? []
      writes.push({ sql, params })

      if (sql.includes('update "tasks"')) {
        const nextStatus = params[0]
        if (typeof nextStatus === 'string') {
          if (sql.includes('where "id" in')) {
            const targetIds = new Set(params.filter((param): param is string => typeof param === 'string'))
            for (const row of mutableTasks) {
              if (targetIds.has(row.id)) {
                row.status = nextStatus
                row.updated_at = RECENT_ISO
              }
            }
          } else {
            const targetId = params.at(-1)
            const row = mutableTasks.find((task) => task.id === targetId)
            if (row) {
              row.status = nextStatus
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

describe('TasksSurface triage & filters', () => {
  it('filters by Active, Waiting, Stale (>30d), Completed, and Project', async () => {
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

    fireEvent.click(screen.getByRole('button', { name: 'Waiting' }))
    expect(screen.getByText('Waiting on CPA quote')).not.toBeNull()
    expect(screen.queryByText('Book plumber')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Stale (>30d)' }))
    expect(screen.getByText('Organize garage shelves')).not.toBeNull()
    expect(screen.queryByText('Annual insurance renewal')).toBeNull()
    expect(screen.queryByText('Book plumber')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Completed' }))
    expect(screen.getByText('Renew passport')).not.toBeNull()
    expect(screen.queryByText('Organize garage shelves')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Active' }))
    const projectSelect = screen.getByLabelText('Filter by project')
    fireEvent.change(projectSelect, { target: { value: 'proj-house' } })
    expect(screen.getByText('Book plumber')).not.toBeNull()
    expect(screen.queryByText('Waiting on CPA quote')).toBeNull()

    fireEvent.change(projectSelect, { target: { value: '__none__' } })
    expect(screen.getByText('Organize garage shelves')).not.toBeNull()
    expect(screen.queryByText('Book plumber')).toBeNull()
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
