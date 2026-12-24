// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { rawTaskRow } from '../../test/task-completion-fixtures'
import { installFakeBridge, renderWithProviders } from '../../test/utils'
import {
  isToolPartAwaitingApproval,
  isToolPartPending,
  toolNameFromPart,
  type ToolPart,
} from '../../lib/ai/ui-message-utils'
import { ChatToolChip } from './chat-tool-chip'

function renderChip(part: ToolPart): void {
  render(<ChatToolChip part={part} />)
}

const taskRow = rawTaskRow({
  title: 'Send the investor update',
  due_at: '2026-07-14',
  created_at: '2026-07-01T00:00:00.000Z',
  updated_at: '2026-07-12T00:00:00.000Z',
})

function renderTaskChip(
  part: ToolPart,
  options: {
    row?: typeof taskRow | null
    onApprovalResponse?: (response: { id: string; approved: boolean }) => void
  } = {},
): void {
  installFakeBridge({
    query: (sql, params) => {
      if (!sql.includes('from "tasks"')) return []
      const row = options.row === undefined ? taskRow : options.row
      return row && params[0] === row.id ? [row] : []
    },
  })
  renderWithProviders(
    <ChatToolChip
      part={part}
      settled
      {...(options.onApprovalResponse ? { onApprovalResponse: options.onApprovalResponse } : {})}
    />,
  )
}

describe('toolNameFromPart', () => {
  it('strips the tool- prefix', () => {
    expect(toolNameFromPart({ type: 'tool-search_records' })).toBe('search_records')
    expect(toolNameFromPart({ type: 'tool-list_projects' })).toBe('list_projects')
  })

  it('returns the type unchanged when no prefix', () => {
    expect(toolNameFromPart({ type: 'search_records' })).toBe('search_records')
  })
})

describe('isToolPartPending', () => {
  it('is pending for input-streaming state', () => {
    expect(isToolPartPending({ type: 'tool-x', state: 'input-streaming' })).toBe(true)
  })

  it('is pending for input-available state', () => {
    expect(isToolPartPending({ type: 'tool-x', state: 'input-available' })).toBe(true)
  })

  it('is not pending for output-available state', () => {
    expect(isToolPartPending({ type: 'tool-x', state: 'output-available' })).toBe(false)
  })

  it('is not pending for output-error state', () => {
    expect(isToolPartPending({ type: 'tool-x', state: 'output-error' })).toBe(false)
  })

  it('is not pending when settled is true even for input-streaming or input-available', () => {
    expect(
      isToolPartPending({ type: 'tool-x', state: 'input-streaming' }, { settled: true }),
    ).toBe(false)
    expect(
      isToolPartPending({ type: 'tool-x', state: 'input-available' }, { settled: true }),
    ).toBe(false)
  })
})

describe('isToolPartAwaitingApproval', () => {
  it('is awaiting approval only when approval-requested has an approval id', () => {
    expect(
      isToolPartAwaitingApproval({
        type: 'tool-create_task',
        state: 'approval-requested',
        approval: { id: 'approval-1' },
      }),
    ).toBe(true)
    expect(isToolPartAwaitingApproval({ type: 'tool-create_task', state: 'approval-requested' })).toBe(false)
    expect(
      isToolPartAwaitingApproval({
        type: 'tool-create_task',
        state: 'output-available',
        approval: { id: 'approval-1' },
      }),
    ).toBe(false)
  })
})

describe('ChatToolChip — search_records', () => {
  it('shows the query while pending', () => {
    renderChip({
      type: 'tool-search_records',
      toolCallId: 'tc-1',
      state: 'input-available',
      input: { query: 'Maya budget' },
    })
    expect(screen.getByText(/Searched "Maya budget"/)).not.toBeNull()
  })

  it('shows count when settled with results', () => {
    renderChip({
      type: 'tool-search_records',
      toolCallId: 'tc-1',
      state: 'output-available',
      input: { query: 'Atlas deadline' },
      output: { hits: [{}, {}], count: 2 },
    })
    expect(screen.getByText(/Searched "Atlas deadline"/)).not.toBeNull()
    expect(screen.getByText(/2 results/)).not.toBeNull()
  })

  it('shows singular "result" for count of 1', () => {
    renderChip({
      type: 'tool-search_records',
      toolCallId: 'tc-1',
      state: 'output-available',
      input: { query: 'q' },
      output: { hits: [{}], count: 1 },
    })
    expect(screen.getByText(/1 result\b/)).not.toBeNull()
  })

  it('shows zero results', () => {
    renderChip({
      type: 'tool-search_records',
      toolCallId: 'tc-1',
      state: 'output-available',
      input: { query: 'nothing' },
      output: { hits: [], count: 0 },
    })
    expect(screen.getByText(/0 results/)).not.toBeNull()
  })

  it('labels a query-less browse by its filters instead of an empty query', () => {
    renderChip({
      type: 'tool-search_records',
      toolCallId: 'tc-1',
      state: 'output-available',
      input: { recordTypes: ['interaction_transcript'], kinds: ['email'], sort: 'recency' },
      output: { hits: [{}, {}, {}], count: 3 },
    })
    // Kinds win over types for the label, and recency reads as "recent".
    expect(screen.getByText(/Browsed recent email/)).not.toBeNull()
    expect(screen.getByText(/3 results/)).not.toBeNull()
    expect(screen.queryByText(/Searched ""/)).toBeNull()
  })

  it('falls back to record-type labels when no kinds are given', () => {
    renderChip({
      type: 'tool-search_records',
      toolCallId: 'tc-1',
      state: 'output-available',
      input: { recordTypes: ['interaction_transcript'], after: '2026-06-07' },
      output: { hits: [{}], count: 1 },
    })
    expect(screen.getByText(/Browsed recent transcripts/)).not.toBeNull()
  })
})

describe('ChatToolChip — list_projects', () => {
  it('shows generic label while pending', () => {
    renderChip({
      type: 'tool-list_projects',
      toolCallId: 'tc-2',
      state: 'input-available',
      input: {},
    })
    expect(screen.getByText(/Listed projects/)).not.toBeNull()
  })

  it('shows status filter label when provided', () => {
    renderChip({
      type: 'tool-list_projects',
      toolCallId: 'tc-2',
      state: 'output-available',
      input: { status: 'paused' },
      output: { projects: [], count: 0 },
    })
    expect(screen.getByText(/Listed paused projects/)).not.toBeNull()
  })

  it('shows project count when settled', () => {
    renderChip({
      type: 'tool-list_projects',
      toolCallId: 'tc-2',
      state: 'output-available',
      input: {},
      output: { projects: [{}, {}, {}], count: 3 },
    })
    expect(screen.getByText(/3 projects/)).not.toBeNull()
  })

  it('shows singular "project" for count of 1', () => {
    renderChip({
      type: 'tool-list_projects',
      toolCallId: 'tc-2',
      state: 'output-available',
      input: {},
      output: { projects: [{}], count: 1 },
    })
    expect(screen.getByText(/1 project\b/)).not.toBeNull()
  })

  it('renders returned projects as sources', () => {
    const onOpenSource = vi.fn()
    render(
      <ChatToolChip
        part={{
          type: 'tool-list_projects',
          state: 'output-available',
          input: {},
          output: {
            records: [{
              recordType: 'project',
              recordId: 'p1',
              recordRef: 'project:p1',
              title: 'Atlas',
              date: '2026-07-12',
            }],
            count: 1,
          },
        }}
        onOpenSource={onOpenSource}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Atlas/ }))
    expect(onOpenSource).toHaveBeenCalledWith(expect.objectContaining({ recordRef: 'project:p1' }))
  })
})

describe('ChatToolChip — list_tasks', () => {
  it('shows filters, count, and returned task sources', () => {
    const onOpenSource = vi.fn()
    render(
      <ChatToolChip
        part={{
          type: 'tool-list_tasks',
          state: 'output-available',
          input: { statuses: ['open', 'waiting'] },
          output: {
            records: [{
              recordType: 'task',
              recordId: 't1',
              recordRef: 'task:t1',
              title: 'Send proposal',
              date: '2026-07-13',
            }],
            count: 1,
          },
        }}
        onOpenSource={onOpenSource}
      />,
    )

    expect(screen.getByText(/Listed open, waiting tasks/)).not.toBeNull()
    expect(screen.getByText(/1 task\b/)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Send proposal/ }))
    expect(onOpenSource).toHaveBeenCalledWith(expect.objectContaining({ recordRef: 'task:t1' }))
  })
})

describe('ChatToolChip — get_calendar_events', () => {
  it('shows pending label with optional query', () => {
    renderChip({
      type: 'tool-get_calendar_events',
      toolCallId: 'tc-cal-1',
      state: 'input-available',
      input: { query: 'Sarah' },
    })
    expect(screen.getByText('Checked calendar for "Sarah"')).not.toBeNull()
  })

  it('shows event count, Apple Calendar source label, and clickable matched people when settled', () => {
    const onOpenSource = vi.fn()
    render(
      <ChatToolChip
        part={{
          type: 'tool-get_calendar_events',
          toolCallId: 'tc-cal-2',
          state: 'output-available',
          input: { after: '2026-12-04', before: '2026-12-11' },
          output: {
            calendarSource: 'eventkit',
            after: '2026-12-04',
            before: '2026-12-11',
            count: 3,
            events: [
              {
                title: '1:1 with Sarah',
                startsAt: '2026-12-04T10:00:00-06:00',
                endsAt: '2026-12-04T10:30:00-06:00',
                allDay: false,
                organizer: {
                  name: 'Sarah Jones',
                  email: 'sarah@acme.com',
                  personId: 'person-sarah',
                  personName: 'Sarah Jones',
                },
                attendees: [],
              },
            ],
          },
        }}
        onOpenSource={onOpenSource}
      />,
    )

    expect(screen.getByText('1:1 with Sarah')).not.toBeNull()
    expect(screen.queryByRole('button', { name: /1:1 with Sarah/ })).toBeNull()
    expect(screen.getByText('Checked calendar · 3 events · Apple Calendar')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Sarah Jones/ }))
    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({ recordRef: 'person:person-sarah', title: 'Sarah Jones' }),
    )
  })

  it('shows Local Brain source label and clickable fallback interaction source', () => {
    const onOpenSource = vi.fn()
    render(
      <ChatToolChip
        part={{
          type: 'tool-get_calendar_events',
          toolCallId: 'tc-cal-3',
          state: 'output-available',
          input: {},
          output: {
            calendarSource: 'database',
            after: '2026-12-04',
            before: '2026-12-18',
            count: 1,
            events: [
              {
                recordType: 'interaction',
                recordId: 'int-1',
                recordRef: 'interaction:int-1',
                title: 'Board Prep',
                startsAt: '2026-12-05T15:00:00.000Z',
                endsAt: '2026-12-05T16:00:00.000Z',
                allDay: false,
                organizer: null,
                attendees: [],
              },
            ],
          },
        }}
        onOpenSource={onOpenSource}
      />,
    )

    expect(screen.getByText('Checked calendar · 1 event · Local Brain')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Board Prep/ }))
    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({ recordRef: 'interaction:int-1', title: 'Board Prep' }),
    )
  })

  it('shows Stopped when settled while unfinished and renders errors cleanly', () => {
    const { rerender } = render(
      <ChatToolChip
        settled
        part={{
          type: 'tool-get_calendar_events',
          toolCallId: 'tc-cal-4',
          state: 'input-available',
          input: {},
        }}
      />,
    )
    expect(screen.getByText('Checked calendar — Stopped')).not.toBeNull()

    rerender(
      <ChatToolChip
        settled
        part={{
          type: 'tool-get_calendar_events',
          toolCallId: 'tc-cal-5',
          state: 'output-error',
          input: {},
          errorText: 'Invalid date',
        }}
      />,
    )
    expect(screen.getByText('Checked calendar — Invalid date')).not.toBeNull()
  })
})

describe('ChatToolChip — get_records', () => {
  it('shows generic label while pending', () => {
    renderChip({
      type: 'tool-get_records',
      toolCallId: 'tc-3',
      state: 'input-available',
      input: { records: [{ recordType: 'interaction', recordId: 'i1' }] },
    })
    expect(screen.getByText(/Loaded records/)).not.toBeNull()
  })

  it('shows record count when settled', () => {
    renderChip({
      type: 'tool-get_records',
      toolCallId: 'tc-3',
      state: 'output-available',
      input: { records: [{ recordType: 'interaction', recordId: 'i1' }] },
      output: { records: [{}, {}], count: 2 },
    })
    expect(screen.getByText(/Loaded records/)).not.toBeNull()
    expect(screen.getByText(/2 records/)).not.toBeNull()
  })

  it('renders returned record metadata as a compact clickable source', () => {
    const onOpenSource = vi.fn()
    const part: ToolPart = {
      type: 'tool-get_records',
      toolCallId: 'tc-3',
      state: 'output-available',
      input: { records: [{ recordType: 'interaction', recordId: 'i1' }] },
      output: {
        records: [
          {
            recordType: 'interaction',
            recordId: 'i1',
            recordRef: 'interaction:i1',
            title: 'Budget review',
            date: '2026-06-18T09:00:00.000Z',
            found: true,
            chunks: [{ chunkId: 'chunk-1', chunkIndex: 0 }],
          },
        ],
        count: 1,
      },
    }
    render(<ChatToolChip part={part} onOpenSource={onOpenSource} />)

    const source = screen.getByRole('button', { name: /Budget review/ })
    expect(screen.getByText(/Interaction · 2026-06-18/)).not.toBeNull()
    fireEvent.click(source)
    expect(onOpenSource).toHaveBeenCalledWith(
      expect.objectContaining({ recordRef: 'interaction:i1', title: 'Budget review' }),
    )
  })

  it('keeps missing and non-navigable returned records inert', () => {
    renderChip({
      type: 'tool-get_records',
      toolCallId: 'tc-3',
      state: 'output-available',
      input: { records: [] },
      output: {
        records: [
          { recordType: 'document', recordId: 'gone', title: 'Archived doc', found: false },
          { recordType: 'memory', recordId: 'm1', title: 'Private preference', found: true },
        ],
        count: 2,
      },
    })

    expect(screen.queryByRole('button', { name: /Archived doc/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Private preference/ })).toBeNull()
    expect(screen.getByText('Unavailable')).not.toBeNull()
  })
})

describe('ChatToolChip — write tools', () => {
  it('does not query partial task ids while tool input is still streaming', () => {
    let taskQueries = 0
    installFakeBridge({
      query: (sql) => {
        if (sql.includes('from "tasks"')) taskQueries += 1
        return []
      },
    })
    renderWithProviders(
      <ChatToolChip
        part={{
          type: 'tool-complete_task',
          state: 'input-streaming',
          input: { id: '01K' },
        }}
      />,
    )

    expect(screen.getByText('Complete task')).not.toBeNull()
    expect(taskQueries).toBe(0)
  })

  it('revalidates a cached task before enabling approval', async () => {
    let resolveTaskRows: (rows: unknown[]) => void = () => {}
    const taskRows = new Promise<unknown[]>((resolve) => {
      resolveTaskRows = resolve
    })
    installFakeBridge({
      query: (sql) => sql.includes('from "tasks"') ? taskRows : [],
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    })
    queryClient.setQueryData(['task', 'task-1'], {
      id: 'task-1',
      title: 'Stale cached title',
    })
    render(
      <QueryClientProvider client={queryClient}>
        <ChatToolChip
          part={{
            type: 'tool-complete_task',
            state: 'approval-requested',
            input: { id: 'task-1' },
            approval: { id: 'approval-cached' },
          }}
          settled
        />
      </QueryClientProvider>,
    )

    expect(screen.getByText('Loading task…')).not.toBeNull()
    expect(screen.queryByText('Stale cached title')).toBeNull()
    expect(screen.getByRole('button', { name: 'Approve complete task' })).toHaveProperty('disabled', true)

    await act(async () => {
      resolveTaskRows([{ ...taskRow, title: 'Fresh task title' }])
      await taskRows
    })
    expect(await screen.findByText('Fresh task title')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Approve complete task: Fresh task title' })).toHaveProperty(
      'disabled',
      false,
    )
  })

  it('shows the current task title instead of its id before completion', async () => {
    const onApprovalResponse = vi.fn()
    renderTaskChip(
      {
        type: 'tool-complete_task',
        toolCallId: 'tc-complete',
        state: 'approval-requested',
        input: { id: 'task-1', completedAt: '2026-07-13T00:00:00Z' },
        approval: { id: 'approval-complete' },
      },
      { onApprovalResponse },
    )

    expect(screen.getByText('Loading task…')).not.toBeNull()
    const loadingApprove = screen.getByRole('button', { name: 'Approve complete task' })
    const loadingDeny = screen.getByRole('button', { name: 'Deny complete task' })
    expect(loadingApprove).toHaveProperty('disabled', true)
    expect(loadingDeny).toHaveProperty('disabled', false)
    expect(screen.queryByText('task-1')).toBeNull()

    expect(await screen.findByText('Send the investor update')).not.toBeNull()
    expect(screen.queryByText('task-1')).toBeNull()
    expect(screen.getByText('completedAt')).not.toBeNull()
    expect(screen.getByText('2026-07-13T00:00:00Z')).not.toBeNull()

    const approve = screen.getByRole('button', {
      name: 'Approve complete task: Send the investor update',
    })
    expect(approve).toHaveProperty('disabled', false)
    fireEvent.click(approve)
    expect(onApprovalResponse).toHaveBeenCalledWith({ id: 'approval-complete', approved: true })
  })

  it('shows that completion uses the current time when no timestamp is supplied', async () => {
    renderTaskChip({
      type: 'tool-complete_task',
      state: 'approval-requested',
      input: { id: 'task-1' },
      approval: { id: 'approval-complete-now' },
    })

    expect(await screen.findByText('Send the investor update')).not.toBeNull()
    expect(screen.getByText('completedAt')).not.toBeNull()
    expect(screen.getByText('Now')).not.toBeNull()
  })

  it('fails closed when the target task cannot be loaded while keeping denial available', async () => {
    const onApprovalResponse = vi.fn()
    renderTaskChip(
      {
        type: 'tool-complete_task',
        state: 'approval-requested',
        input: { id: 'missing-task' },
        approval: { id: 'approval-missing' },
      },
      { row: null, onApprovalResponse },
    )

    expect(await screen.findByText('Task unavailable — verify the ID below')).not.toBeNull()
    expect(screen.getByText('missing-task')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Approve complete task' })).toHaveProperty('disabled', true)

    const deny = screen.getByRole('button', { name: 'Deny complete task' })
    expect(deny).toHaveProperty('disabled', false)
    fireEvent.click(deny)
    expect(onApprovalResponse).toHaveBeenCalledWith({ id: 'approval-missing', approved: false })
  })

  it('resolves the exact task id without trimming the mutation target', async () => {
    renderTaskChip({
      type: 'tool-complete_task',
      state: 'approval-requested',
      input: { id: ' task-1 ' },
      approval: { id: 'approval-spaced-id' },
    })

    expect(await screen.findByText('Task unavailable — verify the ID below')).not.toBeNull()
    expect(screen.queryByText('Send the investor update')).toBeNull()
    expect(screen.getByRole('button', { name: 'Approve complete task' })).toHaveProperty('disabled', true)
  })

  it('renders every normalized approval field with icon-only controls', () => {
    const onApprovalResponse = vi.fn()
    render(
      <ChatToolChip
        part={{
          type: 'tool-create_task',
          toolCallId: 'tc-4',
          state: 'approval-requested',
          input: { title: 'Send budget', status: 'open', dueAt: '2026-06-24' },
          approval: { id: 'approval-1' },
        }}
        settled
        onApprovalResponse={onApprovalResponse}
      />,
    )

    expect(screen.getByText('Create task')).not.toBeNull()
    expect(screen.getByText('Needs approval')).not.toBeNull()
    expect(screen.getByText('Send budget')).not.toBeNull()
    expect(screen.getByText('status')).not.toBeNull()
    expect(screen.getByText('open')).not.toBeNull()
    expect(screen.getByText('dueAt')).not.toBeNull()
    expect(screen.getByText('2026-06-24')).not.toBeNull()
    expect(screen.queryByText('Approve')).toBeNull()
    expect(screen.queryByText('Deny')).toBeNull()

    const buttons = screen.getAllByRole('button')
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Deny create task')
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Approve create task')

    fireEvent.click(screen.getByRole('button', { name: /Approve create task/ }))
    expect(onApprovalResponse).toHaveBeenCalledWith({ id: 'approval-1', approved: true })
    fireEvent.click(screen.getByRole('button', { name: /Deny create task/ }))
    expect(onApprovalResponse).toHaveBeenCalledWith({ id: 'approval-1', approved: false })
  })

  it('shows the request but accepts no decision until the reply settles', () => {
    const onApprovalResponse = vi.fn()
    render(
      <ChatToolChip
        part={{
          type: 'tool-create_task',
          state: 'approval-requested',
          input: { title: 'Send budget' },
          approval: { id: 'approval-1' },
        }}
        onApprovalResponse={onApprovalResponse}
      />,
    )

    expect(screen.getByText('Send budget')).not.toBeNull()
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveProperty('disabled', true)
      expect(button.getAttribute('title')).toBe('Available when the reply finishes')
      fireEvent.click(button)
    }
    expect(onApprovalResponse).not.toHaveBeenCalled()
  })

  it('renders memory approvals with nested subject fields', () => {
    renderChip({
      type: 'tool-remember_fact',
      toolCallId: 'tc-7',
      state: 'approval-requested',
      input: {
        claim: 'Maya prefers async updates.',
        kind: 'preference',
        confidence: 0.8,
        subjects: [{ recordType: 'person', recordId: 'person-1', role: 'about' }],
      },
      approval: { id: 'approval-2' },
    })

    expect(screen.getByText('Remember fact')).not.toBeNull()
    expect(screen.getByText('Maya prefers async updates.')).not.toBeNull()
    expect(screen.getByText('subjects[0].recordType')).not.toBeNull()
    expect(screen.getByText('person-1')).not.toBeNull()
    expect(screen.getByText('subjects[0].role')).not.toBeNull()
    expect(screen.getByText('about')).not.toBeNull()
    expect(screen.getByText('kind')).not.toBeNull()
    expect(screen.getByText('preference')).not.toBeNull()
    expect(screen.getByText('confidence')).not.toBeNull()
    expect(screen.getByText('0.8')).not.toBeNull()
  })

  it('identifies update targets while preserving the complete field diff', async () => {
    renderTaskChip({
      type: 'tool-update_task',
      toolCallId: 'tc-8',
      state: 'approval-requested',
      input: { id: 'task-1', title: 'Send the final investor update', status: 'done', projectId: null },
      approval: { id: 'approval-3' },
    })

    expect(screen.getByText('Update task')).not.toBeNull()
    expect(await screen.findByText('Send the investor update')).not.toBeNull()
    expect(screen.queryByText('task-1')).toBeNull()
    expect(screen.getByText('title')).not.toBeNull()
    expect(screen.getByText('Send the final investor update')).not.toBeNull()
    expect(screen.getByText('status')).not.toBeNull()
    expect(screen.getByText('done')).not.toBeNull()
    expect(screen.getByText('projectId')).not.toBeNull()
    expect(screen.getByText('Clear')).not.toBeNull()
  })

  it('does not hide sensitive or nested participant fields before approval', () => {
    renderChip({
      type: 'tool-log_interaction',
      toolCallId: 'tc-sensitive',
      state: 'approval-requested',
      input: {
        title: 'Private review',
        bodyText: 'Discuss compensation and health leave.',
        participants: [{
          personId: 'person-7',
          displayName: 'Maya Chen',
          handle: 'maya@example.com',
          role: 'attendee',
        }],
      },
      approval: { id: 'approval-sensitive' },
    })

    expect(screen.getByText('bodyText')).not.toBeNull()
    expect(screen.getByText('Discuss compensation and health leave.')).not.toBeNull()
    expect(screen.getByText('participants[0].personId')).not.toBeNull()
    expect(screen.getByText('participants[0].displayName')).not.toBeNull()
    expect(screen.getByText('participants[0].handle')).not.toBeNull()
    expect(screen.getByText('maya@example.com')).not.toBeNull()
    expect(screen.getByText('participants[0].role')).not.toBeNull()
  })

  it('keeps the approval row stable after approval', () => {
    renderChip({
      type: 'tool-create_task',
      toolCallId: 'tc-9',
      state: 'approval-responded',
      input: { title: 'Send budget' },
      approval: { id: 'approval-4', approved: true },
    })

    expect(screen.getByText('Create task')).not.toBeNull()
    expect(screen.getByText('Approved')).not.toBeNull()
    expect(screen.getByText('Send budget')).not.toBeNull()
    expect(screen.queryByText('Needs approval')).toBeNull()

    const buttons = screen.getAllByRole('button')
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Deny create task')
    expect(buttons[0]).toHaveProperty('disabled', true)
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Approved create task')
    expect(buttons[1]).toHaveProperty('disabled', true)
    expect(buttons[1]?.className).toContain('text-emerald-600')
  })

  it('keeps the approval row stable after denial', () => {
    renderChip({
      type: 'tool-create_task',
      toolCallId: 'tc-10',
      state: 'approval-responded',
      input: { title: 'Send budget' },
      approval: { id: 'approval-5', approved: false },
    })

    expect(screen.getByText('Create task')).not.toBeNull()
    expect(screen.getByText('Denied')).not.toBeNull()
    expect(screen.getByText('Send budget')).not.toBeNull()

    const buttons = screen.getAllByRole('button')
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Denied create task')
    expect(buttons[0]).toHaveProperty('disabled', true)
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Approve create task')
    expect(buttons[1]).toHaveProperty('disabled', true)
  })

  it('renders settled write output as an approved stable row', () => {
    renderChip({
      type: 'tool-remember_fact',
      toolCallId: 'tc-5',
      state: 'output-available',
      input: { claim: 'Alex prefers async updates.' },
      output: { kind: 'memory', action: 'existing', id: 'memory-1' },
    })

    expect(screen.getByText('Remember fact')).not.toBeNull()
    expect(screen.getByText('Approved')).not.toBeNull()
    expect(screen.getByText('Alex prefers async updates.')).not.toBeNull()
    expect(screen.queryByText(/memory-1/)).toBeNull()
  })

  it('retains resolved task context after denial', async () => {
    renderTaskChip({
      type: 'tool-update_task',
      toolCallId: 'tc-6',
      state: 'output-denied',
      input: { id: 'task-1', status: 'done' },
    })

    expect(screen.getByText('Update task')).not.toBeNull()
    expect(screen.getByText('Denied')).not.toBeNull()
    expect(await screen.findByText('Send the investor update')).not.toBeNull()
    expect(screen.queryByText('task-1')).toBeNull()
    expect(screen.getByText('status')).not.toBeNull()
    expect(screen.getByText('done')).not.toBeNull()
  })
})

describe('ChatToolChip — unknown tool', () => {
  it('renders a generic chip for unknown tool names', () => {
    renderChip({
      type: 'tool-do_something',
      toolCallId: 'tc-3',
      state: 'output-available',
      input: {},
    })
    expect(screen.getByText('do something')).not.toBeNull()
  })
})

describe('ChatToolChip — settled unfinished tool calls', () => {
  it('replaces the spinner with the normal icon and Stopped suffix for read tools when settled', () => {
    const { container } = render(
      <ChatToolChip
        settled
        part={{
          type: 'tool-search_records',
          toolCallId: 'tc-stop-1',
          state: 'input-available',
          input: { query: 'quarterly roadmap' },
        }}
      />,
    )

    expect(screen.getByText('Searched "quarterly roadmap" — Stopped')).not.toBeNull()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.querySelector('svg')).not.toBeNull()
  })

  it('settles input-streaming write tools with Stopped instead of spinning forever', () => {
    const { container } = render(
      <ChatToolChip
        settled
        part={{
          type: 'tool-create_task',
          toolCallId: 'tc-stop-2',
          state: 'input-streaming',
          input: { title: 'Draft memo' },
        }}
      />,
    )

    expect(screen.getByText('Create task — Stopped')).not.toBeNull()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.querySelector('svg')).not.toBeNull()
  })

  it('settles unknown pending tools with Stopped when settled', () => {
    const { container } = render(
      <ChatToolChip
        settled
        part={{
          type: 'tool-custom_lookup',
          toolCallId: 'tc-stop-3',
          state: 'input-streaming',
        }}
      />,
    )

    expect(screen.getByText('custom lookup — Stopped')).not.toBeNull()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.querySelector('svg')).not.toBeNull()
  })

  it('keeps spinning while not settled for pending tool calls', () => {
    const { container } = render(
      <ChatToolChip
        settled={false}
        part={{
          type: 'tool-get_records',
          toolCallId: 'tc-live-1',
          state: 'input-available',
        }}
      />,
    )

    expect(screen.getByText('Loaded records')).not.toBeNull()
    expect(screen.queryByText(/Stopped/)).toBeNull()
    expect(container.querySelector('.animate-spin')).not.toBeNull()
  })
})

describe('ChatToolChip — read tool summaries', () => {
  function chipText(part: ToolPart, settled = false): string | null {
    const { container } = render(<ChatToolChip part={part} settled={settled} />)
    return container.querySelector('.lb-tool-summary')?.textContent ?? null
  }

  it.each([
    ['search_records', { query: 'roadmap' }, 'Searched "roadmap" · 2 results'],
    ['search_records', { kinds: ['email'], sort: 'recency' }, 'Browsed recent email · 2 results'],
    ['browse_records', { recordTypes: ['person'] }, 'Browsed people · 2 results'],
    ['get_records', {}, 'Loaded records · 2 records'],
    ['list_tasks', { statuses: ['open', 'waiting'] }, 'Listed open, waiting tasks · 2 tasks'],
    ['list_projects', { status: 'active' }, 'Listed active projects · 2 projects'],
    ['get_calendar_events', { query: 'sync' }, 'Checked calendar for "sync" · 2 events'],
  ])('summarizes a settled %s call with %o', (name, input, expected) => {
    expect(
      chipText({ type: `tool-${name}`, state: 'output-available', input, output: { count: 2 } }),
    ).toBe(expected)
  })

  it.each([
    ['search_records', 'Browsed records · 2 results — Boom'],
    ['get_records', 'Loaded records · 2 records — Boom'],
    ['list_tasks', 'Listed tasks · 2 tasks — Boom'],
    ['list_projects', 'Listed projects · 2 projects — Boom'],
    // The calendar chip alone drops its count and source when the call failed.
    ['get_calendar_events', 'Checked calendar — Boom'],
  ])('summarizes a failed %s call', (name, expected) => {
    expect(
      chipText({
        type: `tool-${name}`,
        state: 'output-error',
        input: {},
        output: { count: 2, calendarSource: 'eventkit' },
        errorText: 'Boom',
      }),
    ).toBe(expected)
  })

  it('keeps unknown tools neutral when they fail', () => {
    const { container } = render(
      <ChatToolChip part={{ type: 'tool-custom_lookup', state: 'output-error', errorText: 'Boom' }} />,
    )
    const chip = container.querySelector('.lb-tool-summary')
    expect(chip?.textContent).toBe('custom lookup — Boom')
    expect(chip?.className).not.toContain('text-destructive')
  })

  it('treats inherited object keys as unknown tools', () => {
    expect(chipText({ type: 'tool-constructor', state: 'output-available' })).toBe('constructor')
  })
})
