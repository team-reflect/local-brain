// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { BrainHealth } from '@local-brain/core'
import { SyncHealthPill } from './sync-health-pill'

const navigateMock = vi.hoisted(() => vi.fn())
const openOnboardingMock = vi.hoisted(() => vi.fn())
const healthDataMock = vi.hoisted(() => ({ current: undefined as BrainHealth | undefined }))

vi.mock('../routing/router', () => ({
  useRouter: () => ({
    navigate: navigateMock,
  }),
}))

vi.mock('../providers/onboarding-modal', () => ({
  useOnboardingModal: () => ({
    open: false,
    step: 1,
    openOnboarding: openOnboardingMock,
    closeOnboarding: vi.fn(),
    setStep: vi.fn(),
  }),
}))

vi.mock('../lib/queries', () => ({
  useBrainHealth: () => ({
    data: healthDataMock.current,
    isLoading: false,
  }),
}))

function makeHealth(overrides: Partial<BrainHealth> = {}): BrainHealth {
  return {
    sources: [
      {
        slug: 'gmail_gws',
        name: 'Gmail',
        count: 120,
        latestAt: '2026-11-29T09:15:00.000Z',
        daysStale: 0.1,
        isRecurring: true,
      },
      {
        slug: 'reflect',
        name: 'Reflect',
        count: 35,
        latestAt: '2026-11-28T22:00:00.000Z',
        daysStale: 0.5,
        isRecurring: true,
      },
    ],
    staleSourceCount: 0,
    latestSyncAt: '2026-11-29T09:15:00.000Z',
    daysSinceLastSync: 0.1,
    embeddings: {
      totalChunks: 2000,
      embeddedChunks: 2000,
      coveragePct: 100,
    },
    staleOpenTasks: 0,
    latestBriefAt: '2026-11-29T08:00:00.000Z',
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  healthDataMock.current = undefined
})

describe('SyncHealthPill', () => {
  it('shows healthy status and opens popover with source details and Semantic search link', () => {
    healthDataMock.current = makeHealth()
    render(<SyncHealthPill />)

    const trigger = screen.getByRole('button', { name: 'Sync health: Synced today' })
    expect(trigger.getAttribute('data-health-state')).toBe('healthy')
    expect(trigger.className).not.toMatch(/\bborder\b/)
    expect(trigger.className).not.toMatch(/(?:^|\s)bg-/)

    fireEvent.click(trigger)

    expect(screen.getByText('Sync & brain health')).toBeDefined()
    expect(screen.getByText('Gmail')).toBeDefined()
    expect(screen.getByText('Reflect')).toBeDefined()
    expect(screen.getByText('100% indexed')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Semantic search' }))
    expect(navigateMock).toHaveBeenCalledWith({ kind: 'settings', section: 'search' })
  })

  it('highlights stale sources and links to stale open tasks', () => {
    healthDataMock.current = makeHealth({
      staleSourceCount: 2,
      staleOpenTasks: 4,
      sources: [
        {
          slug: 'whatsapp',
          name: 'WhatsApp',
          count: 88,
          latestAt: '2026-11-20T09:00:00.000Z',
          daysStale: 9,
          isRecurring: true,
        },
      ],
    })
    render(<SyncHealthPill />)

    const trigger = screen.getByRole('button', { name: 'Sync health: 2 stale sources' })
    expect(trigger.getAttribute('data-health-state')).toBe('attention')

    fireEvent.click(trigger)

    expect(screen.getByText('WhatsApp')).toBeDefined()
    expect(screen.getByText('2026-11-20')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: '4 stale tasks' }))
    expect(navigateMock).toHaveBeenCalledWith({ kind: 'tasks', view: 'stale' })
  })

  it('offers Set up sync in the popover footer when no sources are synced yet', () => {
    healthDataMock.current = makeHealth({
      sources: [],
      staleSourceCount: 0,
      latestSyncAt: null,
      daysSinceLastSync: null,
      embeddings: { totalChunks: 0, embeddedChunks: 0, coveragePct: 100 },
    })
    render(<SyncHealthPill />)

    fireEvent.click(screen.getByRole('button', { name: /Sync health:/ }))

    expect(screen.getByText('No sources synced yet.')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Set up sync' }))
    expect(openOnboardingMock).toHaveBeenCalledWith(3)
  })

  it('shows Apple Calendar as Live and renders superseded Google Calendar lanes as legacy', () => {
    healthDataMock.current = makeHealth({
      liveCalendarEnabled: true,
      staleSourceCount: 0,
      sources: [
        {
          slug: 'gmail_gws',
          name: 'Gmail (gws)',
          count: 120,
          latestAt: '2026-12-04T09:15:00.000Z',
          daysStale: 0.1,
          isRecurring: true,
          supersededBy: null,
        },
        {
          slug: 'google_calendar',
          name: 'Google Calendar',
          count: 831,
          latestAt: '2026-11-30T19:00:00.000Z',
          daysStale: 3.6,
          isRecurring: true,
          supersededBy: 'apple_calendar',
        },
        {
          slug: 'google_calendar_picardo',
          name: 'Google Calendar (Picardo)',
          count: 12,
          latestAt: '2026-11-29T15:00:00.000Z',
          daysStale: 4.7,
          isRecurring: true,
          supersededBy: 'apple_calendar',
        },
      ],
    })
    render(<SyncHealthPill />)

    const trigger = screen.getByRole('button', { name: 'Sync health: Synced today' })
    expect(trigger.getAttribute('data-health-state')).toBe('healthy')

    fireEvent.click(trigger)

    expect(screen.getByText('Apple Calendar')).toBeDefined()
    expect(screen.getByText('Live')).toBeDefined()
    expect(screen.getByText('Google Calendar')).toBeDefined()
    expect(screen.getByText('Google Calendar (Picardo)')).toBeDefined()
    expect(screen.getAllByText('legacy')).toHaveLength(2)
  })

  it('merges SQLite apple_calendar into the single Live Apple Calendar row when live calendar is enabled', () => {
    healthDataMock.current = makeHealth({
      liveCalendarEnabled: true,
      staleSourceCount: 0,
      sources: [
        {
          slug: 'gmail_gws',
          name: 'Gmail (gws)',
          count: 120,
          latestAt: '2026-12-04T09:15:00.000Z',
          daysStale: 0.1,
          isRecurring: true,
          supersededBy: null,
        },
        {
          slug: 'apple_calendar',
          name: 'Apple Calendar',
          count: 14,
          latestAt: '2026-12-04T08:00:00.000Z',
          daysStale: 0.2,
          isRecurring: false,
          supersededBy: null,
        },
      ],
    })
    render(<SyncHealthPill />)

    fireEvent.click(screen.getByRole('button', { name: 'Sync health: Synced today' }))

    expect(screen.getAllByText('Apple Calendar')).toHaveLength(1)
    expect(screen.getByText('Live')).toBeDefined()
    expect(screen.queryByText('2026-12-04')).not.toBeNull() // Gmail date still present
    expect(screen.getAllByText('2026-12-04')).toHaveLength(1)
  })

  it('renders SQLite apple_calendar normally when live calendar is disabled', () => {
    healthDataMock.current = makeHealth({
      liveCalendarEnabled: false,
      staleSourceCount: 0,
      sources: [
        {
          slug: 'apple_calendar',
          name: 'Apple Calendar',
          count: 14,
          latestAt: '2026-12-03T18:00:00.000Z',
          daysStale: 0.8,
          isRecurring: false,
          supersededBy: null,
        },
      ],
    })
    render(<SyncHealthPill />)

    fireEvent.click(screen.getByRole('button', { name: 'Sync health: Synced today' }))

    expect(screen.getAllByText('Apple Calendar')).toHaveLength(1)
    expect(screen.queryByText('Live')).toBeNull()
    expect(screen.getByText('2026-12-03')).toBeDefined()
  })
})
