// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { TodaySurface } from './today'
import { useRouter } from '../routing/router'
import { installFakeBridge, renderWithProviders } from '../test/utils'

const aiMocks = vi.hoisted(() => ({
  generateTodayDailyBrief: vi.fn(),
}))

vi.mock('../lib/ai/daily-brief', () => ({
  generateTodayDailyBrief: aiMocks.generateTodayDailyBrief,
}))

function savedDailyBriefRows(): unknown[] {
  return [
    {
      id: 'note-1',
      kind: 'daily_brief',
      interactionId: null,
      documentId: null,
      subjectType: 'daily_brief',
      subjectId: '2026-06-21',
      title: 'Daily brief - 2026-06-21',
      content: '**Focus:** ship the launch checklist.',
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

function installTodayBridge({ hasBrief }: { hasBrief: boolean }): void {
  installFakeBridge({
    query: (sql, params) => {
      const firstParam = params[0]
      if (firstParam === 'model.aiProviders') {
        return [
          {
            valueJson: JSON.stringify([
              { id: 'provider-1', provider: 'openai', model: 'gpt-5.5', keyHint: '12345' },
            ]),
          },
        ]
      }
      if (firstParam === 'model.defaultAiProviderId') {
        return [{ valueJson: JSON.stringify('provider-1') }]
      }
      if (isDailyBriefNoteQuery(sql)) {
        return hasBrief ? savedDailyBriefRows() : []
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
    expect(screen.getByText(/^Generated /)).not.toBeNull()
    expect(aiMocks.generateTodayDailyBrief).not.toHaveBeenCalled()
  })

  it('auto-generates when today has no saved brief', async () => {
    installTodayBridge({ hasBrief: false })
    renderWithProviders(<TodaySurface />)

    await waitFor(() => expect(aiMocks.generateTodayDailyBrief).toHaveBeenCalledTimes(1))
  })

  it('shows a rotating spinner while auto-generating', async () => {
    let resolveBrief: (value: unknown) => void = () => {}
    aiMocks.generateTodayDailyBrief.mockImplementation(
      () => new Promise((resolve) => {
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
      query: (sql, params) => {
        const firstParam = params[0]
        if (firstParam === 'model.aiProviders') {
          return [{ valueJson: JSON.stringify([]) }]
        }
        if (firstParam === 'model.defaultAiProviderId') return []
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
    expect(screen.queryByText(/Generate a grounded brief/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Focus:')).not.toBeNull()
    expect(briefAttempts).toBe(2)
  })

  it('keeps a stale brief visible when refreshing it fails', async () => {
    let briefAttempts = 0
    installFakeBridge({
      query: (sql, params) => {
        const firstParam = params[0]
        if (firstParam === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.5', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (firstParam === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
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
    expect(screen.queryByText(/Generate a grounded brief/)).toBeNull()
    expect(briefAttempts).toBe(2)
  })

  it('renders CLI-written daily briefs without desktop providers or auto-regeneration', async () => {
    installFakeBridge({
      query: (sql, params) => {
        const firstParam = params[0]
        if (firstParam === 'model.aiProviders') {
          return [{ valueJson: JSON.stringify([]) }]
        }
        if (firstParam === 'model.defaultAiProviderId') return []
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
    expect(screen.getByText(/^Generated /)).not.toBeNull()
    expect(aiMocks.generateTodayDailyBrief).not.toHaveBeenCalled()
  })
})

function RouteProbe() {
  const { route } = useRouter()
  return <output data-testid="active-route">{JSON.stringify(route)}</output>
}

describe('TodaySurface brain health strip', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    aiMocks.generateTodayDailyBrief.mockResolvedValue(savedDailyBriefRows()[0])
  })

  it('renders a quiet healthy indicator when sync, embeddings, and tasks are fresh', async () => {
    const freshIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    installFakeBridge({
      query: (sql, params) => {
        if (params[0] === 'model.aiProviders') return [{ valueJson: JSON.stringify([]) }]
        if (isDailyBriefNoteQuery(sql)) return savedDailyBriefRows()
        if (sql.includes('from "sources"')) {
          return [{ id: 's-gmail', slug: 'gmail', name: 'Gmail' }]
        }
        if (sql.includes('inner join "interactions"')) {
          return [{ source_id: 's-gmail', count: 25, latest_at: freshIso }]
        }
        if (sql.includes('inner join "chunk_embeddings"')) return [{ count: 100 }]
        if (sql.includes('from "content_chunks"')) return [{ count: 100 }]
        if (sql.includes('from "tasks"') && /count/i.test(sql)) return [{ count: 0 }]
        return []
      },
    })

    renderWithProviders(<TodaySurface />)

    const strip = await screen.findByLabelText('Brain health')
    expect(strip.getAttribute('data-health-state')).toBe('healthy')
    expect(strip.textContent).toContain('Synced today')
    expect(strip.textContent).toContain('100% indexed')
  })

  it('highlights attention states and routes to stale tasks and semantic search settings', async () => {
    const staleIso = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
    installFakeBridge({
      query: (sql, params) => {
        if (params[0] === 'model.aiProviders') return [{ valueJson: JSON.stringify([]) }]
        if (isDailyBriefNoteQuery(sql)) return savedDailyBriefRows()
        if (sql.includes('from "sources"')) {
          return [{ id: 's-gmail', slug: 'gmail', name: 'Gmail' }]
        }
        if (sql.includes('inner join "interactions"')) {
          return [{ source_id: 's-gmail', count: 12, latest_at: staleIso }]
        }
        if (sql.includes('inner join "chunk_embeddings"')) return [{ count: 40 }]
        if (sql.includes('from "content_chunks"')) return [{ count: 100 }]
        if (sql.includes('from "tasks"') && /count/i.test(sql)) return [{ count: 14 }]
        return []
      },
    })

    renderWithProviders(
      <>
        <RouteProbe />
        <TodaySurface />
      </>,
    )

    const strip = await screen.findByRole('status', { name: 'Brain health' })
    expect(strip.getAttribute('data-health-state')).toBe('attention')
    expect(strip.textContent).toContain('Synced 5d ago')
    expect(strip.textContent).toContain('1 stale source')

    fireEvent.click(screen.getByRole('button', { name: '14 stale tasks' }))
    expect(screen.getByTestId('active-route').textContent).toBe(
      JSON.stringify({ kind: 'tasks', view: 'stale' }),
    )

    fireEvent.click(screen.getByRole('button', { name: '40% indexed' }))
    expect(screen.getByTestId('active-route').textContent).toBe(
      JSON.stringify({ kind: 'settings', section: 'search' }),
    )
  })
})
