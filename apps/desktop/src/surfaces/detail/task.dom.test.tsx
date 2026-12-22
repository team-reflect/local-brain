// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { TaskDetail } from './task'
import { installFakeBridge, renderWithProviders } from '../../test/utils'

interface CapturedCall {
  command: string
  args: Record<string, unknown>
}

interface TaskRow {
  id: string
  title: string
  description: string | null
  status: string
  priority: number | null
  project_id: string | null
  due_at: string | null
  scheduled_for: string | null
  completed_at: string | null
  origin_document_id: string | null
  origin_interaction_id: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
}

const taskRow: TaskRow = {
  id: 't1',
  title: 'Send deck',
  description: 'Old notes',
  status: 'open',
  priority: 2,
  project_id: 'pr1',
  due_at: '2026-07-01',
  scheduled_for: null,
  completed_at: null,
  origin_document_id: null,
  origin_interaction_id: null,
  created_at: '2026-06-01T00:00:00.000Z',
  updated_at: '2026-06-01T00:00:00.000Z',
  archived_at: null,
}

const projectRow = {
  id: 'pr1',
  name: 'Launch',
  summary: null,
  status: 'active',
  target_date: null,
  completed_on: null,
  archived_at: null,
  created_at: '2026-06-01T00:00:00.000Z',
  updated_at: '2026-06-01T00:00:00.000Z',
  kind: null,
  notes: null,
  started_on: null,
}

function installTaskDetailBridge(
  overrides: Partial<TaskRow> = {},
  { completionWrite }: { completionWrite?: Promise<number> } = {},
): CapturedCall[] {
  const calls: CapturedCall[] = []
  const row = { ...taskRow, ...overrides }
  installFakeBridge({
    respond: (command, args) => {
      calls.push({ command, args })
      if (command === 'db_execute' && String(args['sql']).includes('update "tasks"')) {
        const params = args['params'] as unknown[]
        if ((params[0] === 'done' || params[0] === 'open') && params.length === 4) {
          const status = params[0]
          const applyCompletion = (): number => {
            row.status = status
            row.completed_at = typeof params[1] === 'string' ? params[1] : null
            return 1
          }
          return completionWrite ? completionWrite.then(applyCompletion) : applyCompletion()
        }
        if (String(args['sql']).includes('"title" = ?')) row.title = String(params[0])
      }
      return undefined
    },
    query: (sql) => {
      if (sql.includes('from "tasks"') && sql.includes('where "id" = ?')) return [row]
      if (sql.includes('from "projects"') && !sql.includes('inner join')) return [projectRow]
      return []
    },
  })
  return calls
}

function updateCalls(calls: CapturedCall[]): CapturedCall[] {
  return calls.filter(
    (call) => call.command === 'db_execute' && String(call.args['sql']).includes('update "tasks"'),
  )
}

async function waitForUpdate(calls: CapturedCall[]): Promise<unknown[]> {
  await waitFor(() => expect(updateCalls(calls).length).toBeGreaterThan(0))
  return updateCalls(calls).at(-1)?.args['params'] as unknown[]
}

/** Each field saves on its own, so look across every write made so far. */
async function waitForUpdatesContaining(calls: CapturedCall[], expected: unknown[]): Promise<void> {
  await waitFor(() => {
    const written = updateCalls(calls).flatMap((call) => call.args['params'] as unknown[])
    for (const value of expected) expect(written).toContain(value)
  })
}

async function waitForUpdateContaining(calls: CapturedCall[], expected: unknown[]): Promise<unknown[]> {
  await waitFor(() => {
    const params = updateCalls(calls).at(-1)?.args['params'] as unknown[] | undefined
    expect(params).toBeDefined()
    for (const value of expected) expect(params).toContain(value)
  })
  return updateCalls(calls).at(-1)?.args['params'] as unknown[]
}

describe('TaskDetail inline editing', () => {
  it('autosaves editable fields inline', async () => {
    const calls = installTaskDetailBridge()
    renderWithProviders(<TaskDetail id="t1" />)

    expect(await screen.findByRole('button', { name: 'Edit title' })).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(screen.getByText('Normal')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '  Send revised deck  ' } })
    fireEvent.blur(screen.getByLabelText('Title'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: '  Add pricing  ' } })
    fireEvent.blur(screen.getByLabelText('Description'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit status' }))
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'waiting' } })
    fireEvent.blur(screen.getByLabelText('Status'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit priority' }))
    fireEvent.change(screen.getByLabelText('Priority'), { target: { value: '3' } })
    fireEvent.blur(screen.getByLabelText('Priority'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit due' }))
    fireEvent.change(screen.getByLabelText('Due'), { target: { value: '2026-07-10' } })
    fireEvent.blur(screen.getByLabelText('Due'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit scheduled' }))
    fireEvent.change(screen.getByLabelText('Scheduled'), { target: { value: '2026-07-08' } })
    fireEvent.blur(screen.getByLabelText('Scheduled'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit project' }))
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '' } })

    await waitForUpdatesContaining(calls, [
      'Send revised deck',
      'Add pricing',
      'waiting',
      3,
      '2026-07-10',
      '2026-07-08',
      null,
    ])
  })

  it('does not save an invalid blank title', async () => {
    const calls = installTaskDetailBridge()
    renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '   ' } })

    expect(await screen.findByText('Title is required')).toBeDefined()
    expect(updateCalls(calls)).toHaveLength(0)
  })

  it('blocks completion while invalid edits could overwrite its status', async () => {
    const calls = installTaskDetailBridge()
    renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '   ' } })

    expect(await screen.findByText('Title is required')).toBeDefined()
    const completion = screen.getByRole('checkbox', { name: 'Complete Untitled task' })
    expect(completion).toHaveProperty('disabled', true)
    fireEvent.click(completion)
    expect(updateCalls(calls)).toHaveLength(0)

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Recovered title' } })
    await waitForUpdateContaining(calls, ['Recovered title'])
    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: 'Complete Recovered title' })).toHaveProperty(
        'disabled',
        false,
      )
    })
    expect(
      updateCalls(calls).some((call) => {
        const params = call.args['params'] as unknown[]
        return params.length === 4 && params[0] === 'done'
      }),
    ).toBe(false)
  })

  it('locks inline editing while a completion write is pending', async () => {
    let resolveCompletion: (value: number) => void = () => {}
    const completionWrite = new Promise<number>((resolve) => {
      resolveCompletion = resolve
    })
    const calls = installTaskDetailBridge({}, { completionWrite })
    renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }))
    const titleInput = screen.getByLabelText('Title')
    const completion = screen.getByRole('checkbox', { name: 'Complete Send deck' })
    fireEvent.click(completion)

    const details = screen.getByRole('group', { name: 'Task details' })
    await waitFor(() => expect(details).toHaveProperty('disabled', true))
    expect(titleInput.matches(':disabled')).toBe(true)
    expect(details.contains(screen.getByRole('button', { name: 'Edit status' }))).toBe(true)
    expect(screen.getByRole('checkbox')).toBe(completion)
    expect(completion.getAttribute('aria-busy')).toBe('true')
    expect(screen.getByLabelText('Updating Send deck')).toBeDefined()

    resolveCompletion(1)

    await waitFor(() => expect(details).toHaveProperty('disabled', false))
    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: 'Reopen Send deck' })).toBe(completion)
      expect(completion.getAttribute('aria-busy')).toBe('false')
    })
    expect(screen.queryByLabelText('Updating Send deck')).toBeNull()
    expect(updateCalls(calls)).toHaveLength(1)
  })

  it('sets completedAt when status changes to done', async () => {
    const calls = installTaskDetailBridge({ status: 'open', completed_at: null })
    renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit status' }))
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'done' } })

    const params = await waitForUpdate(calls)
    expect(params).toContain('done')
    expect(params.some((param) => typeof param === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(param))).toBe(true)
  })

  it('clears completedAt when status changes away from done', async () => {
    const calls = installTaskDetailBridge({ status: 'done', completed_at: '2026-06-18' })
    renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit status' }))
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'open' } })

    const params = await waitForUpdate(calls)
    expect(params).toContain('open')
    expect(params).toContain(null)
    expect(screen.getByRole('button', { name: 'Edit completed' }).textContent).toContain('—')
  })

  it('allows explicit completed date edits on non-done tasks', async () => {
    const calls = installTaskDetailBridge({ status: 'open', completed_at: null })
    renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit completed' }))
    fireEvent.change(screen.getByLabelText('Completed'), { target: { value: '2026-06-22' } })

    const params = await waitForUpdateContaining(calls, ['2026-06-22'])
    expect(params).not.toContain('open')
  })

  it('flushes pending valid edits when unmounted', async () => {
    const calls = installTaskDetailBridge()
    const { unmount } = renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Unmounted edit' } })
    unmount()

    await waitForUpdateContaining(calls, ['Unmounted edit'])
  })

  it('keeps the active field open after autosave refetches the task', async () => {
    const calls = installTaskDetailBridge()
    renderWithProviders(<TaskDetail id="t1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Focused edit' } })

    await waitForUpdateContaining(calls, ['Focused edit'])
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Focused edit')
  })

  it('renders the task title once with compact inline property pills', async () => {
    installTaskDetailBridge()
    renderWithProviders(<TaskDetail id="t1" />)

    const matches = await screen.findAllByText('Send deck')
    expect(matches).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Send deck')
    expect(screen.getByLabelText('Task properties')).not.toBeNull()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Edit project' }).textContent).toContain('Launch')
    })
  })
})
