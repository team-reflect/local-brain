// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { BrainHealth } from '@local-brain/core'
import { readSetupStripDismissed } from '../../lib/onboarding'
import { SetupChecklistCard } from './setup-checklist-card'

const openOnboardingMock = vi.hoisted(() => vi.fn())

interface MockQueryState {
  brainRoot: string | null | undefined
  selfName: string | null | undefined
  cliState: string | undefined
  skillState: string | undefined
  skills: Array<{ id: string; installState: string }> | undefined
  calendarAuth: string | undefined
  calendarEnabled: boolean | undefined
  health: BrainHealth | undefined
}

const queryState = vi.hoisted(
  (): MockQueryState => ({
    brainRoot: '/Users/alex/PersonalBrain',
    selfName: null,
    cliState: 'missing',
    skillState: 'missing',
    skills: [
      { id: 'brain', installState: 'missing' },
      { id: 'brain-backfill', installState: 'missing' },
      { id: 'brain-sync', installState: 'missing' },
      { id: 'brain-task-review', installState: 'missing' },
    ],
    calendarAuth: 'notDetermined',
    calendarEnabled: false,
    health: {
      sources: [],
      staleSourceCount: 0,
      latestSyncAt: null,
      daysSinceLastSync: null,
      embeddings: { totalChunks: 0, embeddedChunks: 0, coveragePct: 100 },
      staleOpenTasks: 0,
      latestBriefAt: null,
    },
  }),
)

vi.mock('../../providers/onboarding-modal', () => ({
  useOnboardingModal: () => ({
    open: false,
    step: 1,
    openOnboarding: openOnboardingMock,
    closeOnboarding: vi.fn(),
    setStep: vi.fn(),
  }),
}))

vi.mock('../../lib/queries', () => ({
  useActiveBrain: () => ({
    data:
      queryState.brainRoot === undefined
        ? undefined
        : queryState.brainRoot
          ? { rootPath: queryState.brainRoot, name: 'Personal' }
          : null,
  }),
  useSelf: () => ({
    data:
      queryState.selfName === undefined
        ? undefined
        : queryState.selfName
          ? { id: 'self-1', fullName: queryState.selfName, preferredName: null }
          : null,
  }),
  useCliStatus: () => ({
    data: queryState.cliState ? { installState: queryState.cliState } : undefined,
  }),
  useSkillStatus: () => ({
    data:
      queryState.skillState && queryState.skills
        ? { installState: queryState.skillState, skills: queryState.skills }
        : undefined,
  }),
  useCalendarAuthorization: () => ({
    data: queryState.calendarAuth,
  }),
  useCalendarSettings: () => ({
    data:
      queryState.calendarEnabled !== undefined
        ? { enabled: queryState.calendarEnabled, selectedCalendarIds: [] }
        : undefined,
  }),
  useBrainHealth: () => ({
    data: queryState.health,
  }),
}))

function resetState(): void {
  queryState.brainRoot = '/Users/alex/PersonalBrain'
  queryState.selfName = null
  queryState.cliState = 'missing'
  queryState.skillState = 'missing'
  queryState.skills = [
    { id: 'brain', installState: 'missing' },
    { id: 'brain-backfill', installState: 'missing' },
    { id: 'brain-sync', installState: 'missing' },
    { id: 'brain-task-review', installState: 'missing' },
  ]
  queryState.calendarAuth = 'notDetermined'
  queryState.calendarEnabled = false
  queryState.health = {
    sources: [],
    staleSourceCount: 0,
    latestSyncAt: null,
    daysSinceLastSync: null,
    embeddings: { totalChunks: 0, embeddedChunks: 0, coveragePct: 100 },
    staleOpenTasks: 0,
    latestBriefAt: null,
  }
}

beforeEach(() => {
  localStorage.clear()
  resetState()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('SetupChecklistCard', () => {
  it('renders nothing while status queries are still pending', () => {
    queryState.cliState = undefined
    queryState.skillState = undefined
    queryState.skills = undefined
    queryState.health = undefined

    const { container } = render(<SetupChecklistCard />)
    expect(container.firstChild).toBeNull()
  })

  it('does not flash while only a subset of readiness or dismissal queries have resolved', () => {
    // Only cliStatus resolved so far; skillStatus and activeBrain are still pending.
    queryState.cliState = 'current'
    queryState.skillState = undefined
    queryState.skills = undefined
    queryState.brainRoot = undefined

    const { container } = render(<SetupChecklistCard />)
    expect(container.firstChild).toBeNull()

    // Even when CLI/skills/health resolve, wait for calendar queries before showing.
    queryState.brainRoot = '/Users/alex/PersonalBrain'
    queryState.skillState = 'current'
    queryState.skills = [
      { id: 'brain', installState: 'current' },
      { id: 'brain-backfill', installState: 'current' },
      { id: 'brain-sync', installState: 'current' },
      { id: 'brain-task-review', installState: 'current' },
    ]
    queryState.calendarAuth = undefined
    queryState.calendarEnabled = undefined

    const { container: partialCalendar } = render(<SetupChecklistCard />)
    expect(partialCalendar.firstChild).toBeNull()
  })

  it('renders checklist strip with progress and opens onboarding on Continue setup and chip clicks', () => {
    queryState.selfName = 'Alex MacCaw'

    render(<SetupChecklistCard />)

    expect(screen.getByText('Finish setting up Local Brain')).toBeDefined()
    expect(screen.getByText('1 of 4 ready')).toBeDefined()
    expect(
      screen.getByText(
        'Install agent skills and run your first sync so Today fills automatically.',
      ),
    ).toBeDefined()

    // Identity is done (step 1), so nextIncompleteStep is 2 (CLI & Skills).
    fireEvent.click(screen.getByRole('button', { name: 'Continue setup' }))
    expect(openOnboardingMock).toHaveBeenCalledWith(2)

    openOnboardingMock.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /Identity/ }))
    expect(openOnboardingMock).toHaveBeenCalledWith(1)

    fireEvent.click(screen.getByRole('button', { name: /CLI & Skills/ }))
    expect(openOnboardingMock).toHaveBeenCalledWith(2)

    fireEvent.click(screen.getByRole('button', { name: /Calendar/ }))
    expect(openOnboardingMock).toHaveBeenCalledWith(3)

    fireEvent.click(screen.getByRole('button', { name: /First sync/ }))
    expect(openOnboardingMock).toHaveBeenCalledWith(4)
  })

  it('stays visible on a new brain whose seeded sources all have count 0', () => {
    queryState.cliState = 'current'
    queryState.skillState = 'current'
    queryState.skills = [
      { id: 'brain', installState: 'current' },
      { id: 'brain-backfill', installState: 'current' },
      { id: 'brain-sync', installState: 'current' },
      { id: 'brain-task-review', installState: 'current' },
    ]
    queryState.health = {
      sources: [
        { slug: 'gmail', name: 'Gmail', count: 0, latestAt: null, daysStale: null, isRecurring: true },
        { slug: 'granola', name: 'Granola', count: 0, latestAt: null, daysStale: null, isRecurring: true },
      ],
      staleSourceCount: 0,
      latestSyncAt: null,
      daysSinceLastSync: null,
      embeddings: { totalChunks: 0, embeddedChunks: 0, coveragePct: 100 },
      staleOpenTasks: 0,
      latestBriefAt: null,
    }

    render(<SetupChecklistCard />)
    expect(screen.getByText('Finish setting up Local Brain')).toBeDefined()
    expect(screen.getByText('1 of 4 ready')).toBeDefined()
  })

  it('hides when CLI and skills are current and at least one source is synced', () => {
    queryState.cliState = 'current'
    queryState.skillState = 'current'
    queryState.skills = [
      { id: 'brain', installState: 'current' },
      { id: 'brain-backfill', installState: 'current' },
      { id: 'brain-sync', installState: 'current' },
      { id: 'brain-task-review', installState: 'current' },
    ]
    queryState.health = {
      sources: [
        {
          slug: 'gmail_gws',
          name: 'Gmail',
          count: 12,
          latestAt: '2026-12-01T10:00:00.000Z',
          daysStale: 0.1,
          isRecurring: true,
        },
      ],
      staleSourceCount: 0,
      latestSyncAt: '2026-12-01T10:00:00.000Z',
      daysSinceLastSync: 0.1,
      embeddings: { totalChunks: 20, embeddedChunks: 20, coveragePct: 100 },
      staleOpenTasks: 0,
      latestBriefAt: null,
    }

    const { container } = render(<SetupChecklistCard />)
    expect(container.firstChild).toBeNull()
  })

  it('hides when CLI and skills are current and Apple Calendar is connected', () => {
    queryState.cliState = 'current'
    queryState.skillState = 'current'
    queryState.skills = [
      { id: 'brain', installState: 'current' },
      { id: 'brain-backfill', installState: 'current' },
      { id: 'brain-sync', installState: 'current' },
      { id: 'brain-task-review', installState: 'current' },
    ]
    queryState.calendarAuth = 'fullAccess'
    queryState.calendarEnabled = true

    const { container } = render(<SetupChecklistCard />)
    expect(container.firstChild).toBeNull()
  })

  it('dismisses per brain root without hiding for a different brain', () => {
    const view = render(<SetupChecklistCard />)

    expect(screen.getByText('Finish setting up Local Brain')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss setup checklist' }))

    expect(screen.queryByText('Finish setting up Local Brain')).toBeNull()
    expect(readSetupStripDismissed('/Users/alex/PersonalBrain')).toBe(true)
    expect(readSetupStripDismissed('/Users/alex/WorkBrain')).toBe(false)

    queryState.brainRoot = '/Users/alex/WorkBrain'
    view.rerender(<SetupChecklistCard />)

    expect(screen.getByText('Finish setting up Local Brain')).toBeDefined()
  })
})
