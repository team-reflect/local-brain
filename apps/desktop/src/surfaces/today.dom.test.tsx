// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useQueryClient } from '@tanstack/react-query'
import type { BrainInfo, CliAiDetection } from '@local-brain/core'
import { InspectorSheetProvider } from '../components/inspector-sheet'
import { TodaySurface } from './today'
import { queryKeys } from '../lib/queries/keys'
import { useRouter } from '../routing/router'
import { rawTaskRow } from '../test/task-completion-fixtures'
import { installFakeBridge, renderWithProviders } from '../test/utils'

const aiMocks = vi.hoisted(() => ({
  generateTodayDailyBrief: vi.fn(),
}))

vi.mock('../lib/ai/daily-brief', () => ({
  generateTodayDailyBrief: aiMocks.generateTodayDailyBrief,
}))

function savedDailyBriefRows(content = '**Focus:** ship the launch checklist.'): unknown[] {
  return [
    {
      id: 'note-1',
      kind: 'daily_brief',
      interactionId: null,
      documentId: null,
      subjectType: 'daily_brief',
      subjectId: '2026-06-21',
      title: 'Daily brief - 2026-06-21',
      content,
      contentFormat: 'markdown',
      model: 'openai/gpt-5.5',
      promptFingerprint: 'today-daily-brief-v2',
      sourceId: null,
      metadataJson: null,
      generatedAt: '2026-06-21T16:00:00.000Z',
      createdAt: '2026-06-21T16:00:00.000Z',
      updatedAt: '2026-06-21T16:00:00.000Z',
    },
  ]
}

function isDailyBriefNoteQuery(sql: string): boolean {
  return sql.includes('select * from "ai_notes"')
}

function makeDetection(available: boolean): CliAiDetection {
  return {
    claude: {
      id: 'claude',
      installed: available,
      authenticated: available,
      available,
      binaryPath: available ? '/opt/homebrew/bin/claude' : null,
      version: available ? 'claude 2.1.0' : null,
      authSummary: available ? 'Claude Max (claude.ai)' : null,
      detail: available ? null : 'Install Claude Code CLI and run `claude auth login`.',
    },
    codex: {
      id: 'codex',
      installed: false,
      authenticated: false,
      available: false,
      binaryPath: null,
      version: null,
      authSummary: null,
      detail: 'Install Codex CLI and run `codex login`.',
    },
  }
}

function installTodayBridge({
  hasBrief,
  briefContent,
  cliAvailable = true,
}: {
  hasBrief: boolean
  briefContent?: string
  cliAvailable?: boolean
}): void {
  installFakeBridge({
    respond: (command) => {
      if (command === 'cli_ai_detect') return makeDetection(cliAvailable)
      return undefined
    },
    query: (sql) => {
      if (isDailyBriefNoteQuery(sql)) {
        return hasBrief ? savedDailyBriefRows(briefContent) : []
      }
      return []
    },
  })
}

describe('TodaySurface daily brief', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    aiMocks.generateTodayDailyBrief.mockResolvedValue(savedDailyBriefRows()[0])
  })

  it('renders a saved daily brief and offers regeneration', async () => {
    installTodayBridge({ hasBrief: true })
    renderWithProviders(<TodaySurface />)

    expect(await screen.findByText('Focus:')).not.toBeNull()
    expect(screen.getByText('ship the launch checklist.')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Regenerate' })).not.toBeNull()
    expect(screen.getByText(/^Updated /)).not.toBeNull()
    expect(aiMocks.generateTodayDailyBrief).not.toHaveBeenCalled()
  })

  it('keeps old sectioned briefs readable without repeating the lists or regenerating them', async () => {
    const briefContent = [
      '# Daily Brief — Sunday, November 29',
      '## Top Immediate Personal Priorities',
      '- Confirm walkthrough',
      '## Key Waiting Items',
      '- Waiting on CPA estimate',
    ].join('\n')
    installTodayBridge({ hasBrief: true, briefContent })
    renderWithProviders(<TodaySurface />)

    const summary = await screen.findByText('Full brief')
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(/Daily Brief — Sunday/)).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Key Waiting Items' })).toBeNull()
    fireEvent.click(summary)
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('heading', { name: 'Key Waiting Items' })).toBeDefined()
    expect(screen.getByText('Waiting on CPA estimate')).toBeDefined()
    expect(aiMocks.generateTodayDailyBrief).not.toHaveBeenCalled()
  })

  it('opens deduplicated real sources in the inspector, without exposing tokens or missing records', async () => {
    installFakeBridge({
      query: (sql) => {
        if (isDailyBriefNoteQuery(sql)) {
          return savedDailyBriefRows([
            '**Call before noon.** [[record:document:doc]] [[record:interaction:mail]]',
            'The office is closing early. [[record:interaction:mail]] [[record:document:gone]]',
          ].join('\n'))
        }
        if (sql.includes('from "documents"')) return [{ id: 'doc', title: 'New office hours' }]
        if (sql.startsWith('select "id", "title" from "interactions"')) {
          return [{ id: 'mail', title: 'Updated invitation' }]
        }
        return []
      },
    })
    renderWithProviders(
      <InspectorSheetProvider renderers={{ interaction: (id) => <p>Opened {id}</p> }}>
        <TodaySurface />
      </InspectorSheetProvider>,
    )
    const summary = await screen.findByText('2 sources')
    const brief = within(screen.getByLabelText('Daily brief'))
    expect(brief.queryByText(/record:/)).toBeNull()
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(summary)
    expect(brief.getByRole('button', { name: 'New office hours' })).toBeDefined()
    fireEvent.click(brief.getByRole('button', { name: 'Updated invitation' }))
    expect(await screen.findByText('Opened mail')).toBeDefined()
  })

  it('auto-generates when today has no saved brief', async () => {
    installTodayBridge({ hasBrief: false })
    renderWithProviders(<TodaySurface />)

    await waitFor(() => expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(1))
  })

  it('shows a rotating spinner while auto-generating', async () => {
    let resolveBrief: (value: unknown) => void = () => {}
    aiMocks.generateTodayDailyBrief.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBrief = resolve
        }),
    )
    installTodayBridge({ hasBrief: false })
    const { container } = renderWithProviders(<TodaySurface />)

    expect(await screen.findByRole('status', { name: 'Generating daily brief' })).not.toBeNull()
    expect(container.querySelector('.animate-spin')).not.toBeNull()

    resolveBrief(savedDailyBriefRows()[0])
  })

  it('shows only a retryable error when the brief cannot be loaded', async () => {
    let briefAttempts = 0
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_ai_detect') return makeDetection(false)
        return undefined
      },
      query: (sql) => {
        if (isDailyBriefNoteQuery(sql)) {
          briefAttempts += 1
          return briefAttempts === 1
            ? Promise.reject(new Error('daily brief unavailable'))
            : savedDailyBriefRows()
        }
        return []
      },
    })
    renderWithProviders(<TodaySurface />)

    expect(await screen.findByText('Could not load the daily brief.')).not.toBeNull()
    expect(screen.queryByText(/See what changed and what matters today/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Focus:')).not.toBeNull()
    expect(briefAttempts).toBe(2)
  })

  it('keeps a stale brief visible when refreshing it fails', async () => {
    let briefAttempts = 0
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_ai_detect') return makeDetection(true)
        return undefined
      },
      query: (sql) => {
        if (isDailyBriefNoteQuery(sql)) {
          briefAttempts += 1
          return briefAttempts === 1
            ? savedDailyBriefRows()
            : Promise.reject(new Error('daily brief refresh failed'))
        }
        return []
      },
    })
    renderWithProviders(<TodaySurface />)

    expect(await screen.findByText('ship the launch checklist.')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))

    expect(await screen.findByText('Could not load the daily brief.')).not.toBeNull()
    expect(screen.getByText('ship the launch checklist.')).not.toBeNull()
    expect(screen.queryByText(/See what changed and what matters today/)).toBeNull()
    expect(briefAttempts).toBe(2)
  })

  it('renders CLI-written daily briefs without desktop AI CLI or auto-regeneration and offers Configure AI', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_ai_detect') return makeDetection(false)
        return undefined
      },
      query: (sql) => {
        if (isDailyBriefNoteQuery(sql)) {
          return [
            {
              id: 'cli-brief-1',
              kind: 'daily_brief',
              interactionId: null,
              documentId: null,
              subjectType: 'daily_brief',
              subjectId: '2026-11-30',
              title: 'Daily brief - 2026-11-30',
              content: '**CLI synthesis:** Reply to Maya before noon.',
              contentFormat: 'markdown',
              model: null,
              promptFingerprint: null,
              sourceId: null,
              metadataJson: null,
              generatedAt: '2026-11-30T07:30:00.000Z',
              createdAt: '2026-11-30T07:30:00.000Z',
              updatedAt: '2026-11-30T07:30:00.000Z',
            },
          ]
        }
        return []
      },
    })

    renderWithProviders(<TodaySurface />)

    expect(await screen.findByText('CLI synthesis:')).not.toBeNull()
    expect(screen.getByText('Reply to Maya before noon.')).not.toBeNull()
    expect(screen.getByText(/^Updated /)).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Configure AI' })).not.toBeNull()
    expect(aiMocks.generateTodayDailyBrief).not.toHaveBeenCalled()
  })

  it('shows Configure AI when no brief exists and no local AI CLI is ready', async () => {
    installTodayBridge({ hasBrief: false, cliAvailable: false })
    renderWithProviders(<TodaySurface />)

    expect(await screen.findByRole('button', { name: 'Configure AI' })).not.toBeNull()
    expect(aiMocks.generateTodayDailyBrief).not.toHaveBeenCalled()
  })
})

function brainInfo(rootPath: string): BrainInfo {
  return {
    rootPath,
    databasePath: `${rootPath}/brain.sqlite`,
    assetsPath: `${rootPath}/assets`,
    name: 'Brain',
    color: 'indigo',
    createdMs: 1,
    lastOpenedMs: 2,
    isActive: true,
    schemaVersion: 1,
  }
}

function VisitToday() {
  const queryClient = useQueryClient()
  const [visible, setVisible] = useState(true)
  return (
    <>
      <button onClick={() => setVisible(!visible)}>Toggle Today</button>
      <button
        onClick={() => queryClient.setQueryData(queryKeys.activeBrain(), brainInfo('/brains/second'))}
      >
        Switch brain
      </button>
      {visible ? <TodaySurface /> : null}
    </>
  )
}

describe('automatic daily brief generation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_ai_detect') return makeDetection(true)
        if (command === 'active_brain') return brainInfo('/brains/first')
        return undefined
      },
    })
  })

  async function revisitToday(): Promise<void> {
    fireEvent.click(screen.getByText('Toggle Today'))
    expect(screen.queryByLabelText('Daily brief')).toBeNull()
    fireEvent.click(screen.getByText('Toggle Today'))
    await screen.findByLabelText('Daily brief')
  }

  it('shows the running generation after leaving and returning instead of starting another', async () => {
    aiMocks.generateTodayDailyBrief.mockImplementation(() => new Promise(() => {}))
    renderWithProviders(<VisitToday />)
    await waitFor(() => expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(1))

    await revisitToday()
    expect(await screen.findByRole('status', { name: 'Generating daily brief' })).toBeDefined()
    expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(1)
  })

  it('does not retry a failed automatic run on the next visit, but a manual one works', async () => {
    aiMocks.generateTodayDailyBrief.mockRejectedValue(new Error('Usage limit reached'))
    renderWithProviders(<VisitToday />)
    expect(await screen.findByText('Usage limit reached')).toBeDefined()

    await revisitToday()
    const generate = await screen.findByRole('button', { name: 'Generate' })
    await waitFor(() => expect(generate).toHaveProperty('disabled', false))
    expect(screen.getByText('Usage limit reached')).toBeDefined()
    expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(1)

    fireEvent.click(generate)
    await waitFor(() => expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(2))
  })

  it('starts again after a brain switch abandoned the automatic run', async () => {
    aiMocks.generateTodayDailyBrief.mockRejectedValueOnce({
      kind: 'stale',
      message: 'The active brain changed.',
    })
    renderWithProviders(<VisitToday />)
    await waitFor(() => expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(2))
  })

  it('generates once for each brain', async () => {
    aiMocks.generateTodayDailyBrief.mockImplementation(() => new Promise(() => {}))
    renderWithProviders(<VisitToday />)
    await waitFor(() => expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByText('Switch brain'))
    await waitFor(() => expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(2))
  })
})

describe('Today across midnight', () => {
  afterEach(() => vi.useRealTimers())

  it('moves the header and due dates to the new day while the window stays open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(2026, 11, 22, 23, 58, 30) })
    installFakeBridge({
      query: (sql) =>
        sql.includes('from "tasks"')
          ? [{ ...rawTaskRow({ due_at: '2026-12-22', title: 'Due the 22nd' }), project_name: null }]
          : [],
    })
    renderWithProviders(<TodaySurface />)
    const row = await screen.findByText('Due the 22nd')
    const dayTile = document.querySelector('.lb-day-tile')
    expect(dayTile?.textContent).toContain('22')
    expect(screen.queryByText('Overdue')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(2 * 60_000))
    expect(dayTile?.textContent).toContain('23')
    expect(row.isConnected).toBe(true)
    expect(screen.getByText('Overdue')).toBeDefined()
  })
})

function RouteProbe() {
  const { route } = useRouter()
  return <output data-testid="active-route">{JSON.stringify(route)}</output>
}

function TodayHistory() {
  const { route, navigate } = useRouter()
  return route.kind === 'today'
    ? <TodaySurface />
    : <button onClick={() => navigate({ kind: 'today' })}>Go to Today</button>
}

describe('TodaySurface command center layout & interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    aiMocks.generateTodayDailyBrief.mockResolvedValue(savedDailyBriefRows()[0])
  })

  it('restores both pane positions on Back and starts fresh visits at the top', async () => {
    window.history.replaceState(null, '', '/today')
    installTodayBridge({ hasBrief: true })
    renderWithProviders(<TodayHistory />)
    const todayEntry = window.history.state

    const brief = () => screen.getByRole('region', { name: 'Brief and schedule' })
    const actions = () => screen.getByRole('complementary', { name: 'Action rail' })
    await screen.findByText('Focus:')
    expect(brief().tabIndex).toBe(0)
    expect(actions().tabIndex).toBe(0)
    expect(within(brief()).getByLabelText('Daily brief')).toBeDefined()
    expect(within(brief()).getByLabelText('Upcoming schedule')).toBeDefined()
    expect(within(actions()).getByLabelText('Recent activity')).toBeDefined()
    const waiting = await within(actions()).findByLabelText('Waiting on')
    fireEvent.scroll(brief(), { target: { scrollTop: 416 } })
    fireEvent.scroll(actions(), { target: { scrollTop: 92 } })
    fireEvent.click(within(waiting).getByRole('button', { name: 'View all' }))

    fireEvent.click(screen.getByRole('button', { name: 'Go to Today' }))
    await screen.findByText('Focus:')
    expect(brief().scrollTop).toBe(0)
    expect(actions().scrollTop).toBe(0)

    window.history.replaceState(todayEntry, '', '/today')
    fireEvent.popState(window, { state: todayEntry })
    await waitFor(() => {
      expect(brief().scrollTop).toBe(416)
      expect(actions().scrollTop).toBe(92)
    })
  })

  it('greets by first name, omits BrainHealthStrip, and routes Quick Ask to /chat?q=...', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_ai_detect') return makeDetection(false)
        return undefined
      },
      query: (sql) => {
        if (isDailyBriefNoteQuery(sql)) return savedDailyBriefRows()
        if (sql.includes('from "people"') && sql.includes('"is_self" = ?')) {
          return [{ id: 'self-1', full_name: 'Alex MacCaw', preferred_name: null, is_self: 1 }]
        }
        return []
      },
    })

    renderWithProviders(
      <>
        <RouteProbe />
        <TodaySurface />
      </>,
    )

    const heading = await screen.findByRole('heading', {
      level: 1,
      name: /^Good (morning|afternoon|evening), Alex$/,
    })
    expect(heading.textContent).not.toContain('MacCaw')
    expect(screen.queryByLabelText('Brain health')).toBeNull()

    const quickAsk = screen.getByLabelText('Ask your brain')
    fireEvent.change(quickAsk, { target: { value: 'What is on my schedule?' } })
    fireEvent.submit(quickAsk.closest('form') as HTMLFormElement)

    expect(screen.getByTestId('active-route').textContent).toBe(
      JSON.stringify({ kind: 'chat', initialQuery: 'What is on my schedule?' }),
    )
    expect(window.location.search).toBe('?q=What%20is%20on%20my%20schedule%3F')
  })

  it('renders upcoming schedule conflicts, Today/7d/14d toggle, waiting rail, and recent activity inspector', async () => {
    const now = new Date()
    const startA = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      10,
      0,
      0,
      0,
    ).toISOString()
    const endA = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      11,
      0,
      0,
      0,
    ).toISOString()
    const startB = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      10,
      30,
      0,
      0,
    ).toISOString()
    const endB = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      11,
      30,
      0,
      0,
    ).toISOString()
    const pastIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

    installFakeBridge({
      respond: (command) => {
        if (command === 'cli_ai_detect') return makeDetection(false)
        return undefined
      },
      query: (sql) => {
        if (sql.includes('from "task_people"')) {
          return [{ task_id: 't-wait', person_name: 'Jill White' }]
        }
        if (sql.includes('from "interaction_participants"') && sql.includes('distinct')) {
          return [{ interaction_id: 'int-1', person_name: 'Ava Chen' }]
        }
        if (isDailyBriefNoteQuery(sql)) return savedDailyBriefRows()
        if (sql.includes('left join "interaction_event_details"')) {
          return [
            {
              id: 'ev-1',
              kind: 'event',
              title: 'Architect Walkthrough',
              occurred_at: startA,
              ended_at: endA,
              duration_seconds: 3600,
              location: '742 Evergreen',
              summary: null,
              metadata_json: null,
              original_url: null,
              provider_name: 'Google Calendar',
              is_all_day: 0,
              subtype: null,
              venue_name: null,
            },
            {
              id: 'ev-2',
              kind: 'event',
              title: 'Dentist Appointment',
              occurred_at: startB,
              ended_at: endB,
              duration_seconds: 3600,
              location: null,
              summary: null,
              metadata_json: null,
              original_url: null,
              provider_name: 'Google Calendar',
              is_all_day: 0,
              subtype: null,
              venue_name: 'Downtown Dental',
            },
          ]
        }
        if (sql.includes('from "interactions"') && !sql.includes('left join')) {
          return [
            {
              id: 'int-1',
              kind: 'email',
              title: 'Re: Texas Gas autopay confirmation',
              occurred_at: pastIso,
              ended_at: null,
              duration_seconds: null,
              location: null,
              summary: null,
              body: null,
              metadata_json: null,
              original_url: null,
              source_id: null,
              created_at: pastIso,
              updated_at: pastIso,
              archived_at: null,
            },
          ]
        }
        if (sql.includes('from "tasks"')) {
          return [
            {
              id: 't-wait',
              title: 'Waiting on electrician invoice',
              description: null,
              status: 'waiting',
              priority: null,
              project_id: 'p-house',
              project_name: 'House',
              due_at: null,
              scheduled_for: null,
              completed_at: null,
              origin_document_id: null,
              origin_interaction_id: null,
              source_record_type: null,
              source_record_id: null,
              created_at: pastIso,
              updated_at: pastIso,
              archived_at: null,
            },
          ]
        }
        return []
      },
    })

    const inspected: string[] = []
    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          interaction: (id) => {
            inspected.push(`interaction:${id}`)
            return <div data-testid="inspector-interaction">{id}</div>
          },
          task: (id) => {
            inspected.push(`task:${id}`)
            return <div data-testid="inspector-task">{id}</div>
          },
        }}
      >
        <RouteProbe />
        <TodaySurface />
      </InspectorSheetProvider>,
    )

    expect(await screen.findByText('Architect Walkthrough')).not.toBeNull()
    expect(screen.getByText('Dentist Appointment')).not.toBeNull()
    expect(screen.getAllByText('Conflict')).toHaveLength(2)
    expect(await screen.findByTitle('Jill White')).not.toBeNull()
    expect(await screen.findByText('Ava Chen')).not.toBeNull()

    const horizonGroup = screen.getByRole('group', { name: 'Schedule horizon' })
    const toggleToday = within(horizonGroup).getByRole('button', { name: 'Today' })
    const toggle7d = within(horizonGroup).getByRole('button', { name: '7 days' })
    const toggle14d = within(horizonGroup).getByRole('button', { name: '14 days' })

    expect(toggleToday.getAttribute('aria-pressed')).toBe('true')
    expect(toggle7d.getAttribute('aria-pressed')).toBe('false')
    expect(toggle14d.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Show next 7 days' })).toBeNull()

    fireEvent.click(toggle7d)
    expect(toggle7d.getAttribute('aria-pressed')).toBe('true')
    expect(toggleToday.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(toggle14d)
    expect(toggle14d.getAttribute('aria-pressed')).toBe('true')
    expect(toggle7d.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(toggleToday)
    expect(toggleToday.getAttribute('aria-pressed')).toBe('true')
    expect(toggle14d.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(await screen.findByText('Architect Walkthrough'))
    expect(await screen.findByTestId('inspector-interaction')).not.toBeNull()
    expect(inspected).toContain('interaction:ev-1')

    expect(screen.getByText('Waiting on electrician invoice')).not.toBeNull()
    expect(await screen.findByText('Assigned to Jill White')).toBeDefined()
    expect(screen.getByText('Re: Texas Gas autopay confirmation')).not.toBeNull()
  })

  it('shows a project label beneath assigned tasks and leaves unassigned titles alone', async () => {
    const pastIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

    installFakeBridge({
      query: (sql, params) => {
        if (params[0] === 'model.aiProviders') return [{ valueJson: JSON.stringify([]) }]
        if (isDailyBriefNoteQuery(sql)) return savedDailyBriefRows()
        if (sql.includes('from "task_people"')) {
          return [{ task_id: 't-house', person_id: 'p1', person_name: 'Samir Patel' }]
        }
        if (sql.includes('from "tasks"')) {
          return [
            {
              id: 't-unassigned',
              title: 'Export Limitless data before December 1',
              description: null,
              status: 'open',
              priority: 1,
              project_id: null,
              project_name: null,
              due_at: null,
              scheduled_for: null,
              completed_at: null,
              origin_document_id: null,
              origin_interaction_id: null,
              source_record_type: null,
              source_record_id: null,
              created_at: pastIso,
              updated_at: pastIso,
              archived_at: null,
            },
            {
              id: 't-house',
              title: 'Buy remaining house items',
              description: null,
              status: 'open',
              priority: 1,
              project_id: 'p-house',
              project_name: 'House',
              due_at: null,
              scheduled_for: null,
              completed_at: null,
              origin_document_id: null,
              origin_interaction_id: null,
              source_record_type: null,
              source_record_id: null,
              created_at: pastIso,
              updated_at: pastIso,
              archived_at: null,
            },
          ]
        }
        return []
      },
    })

    renderWithProviders(<TodaySurface />)

    const unassignedTitle = await screen.findByText('Export Limitless data before December 1')
    const houseTitle = screen.getByText('Buy remaining house items')

    const unassignedRow = unassignedTitle.parentElement
    const houseRow = houseTitle.parentElement
    expect(unassignedRow?.textContent).toBe('Export Limitless data before December 1')
    expect(houseRow?.lastElementChild?.textContent).toBe('House')
    expect(houseRow?.querySelector('[title="House"]')).not.toBeNull()
    expect(await screen.findByText('Assigned to Samir Patel')).toBeDefined()
  })
})
