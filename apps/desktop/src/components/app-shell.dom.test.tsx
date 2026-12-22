// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within, type RenderResult } from '@testing-library/react'
import type { BrainHealth, Task } from '@local-brain/core'
import { registerAppCommands } from '../lib/commands/app-commands'
import { resetCommands } from '../lib/commands/registry'
import { UpdateProvider } from '../providers/update-provider'
import type { Route } from '../routing/route'
import { WorkspaceToolbar } from './workspace-toolbar'
import { AppShell } from './app-shell'
import { useInspector } from './inspector-sheet'
import { useOnboardingModal } from '../providers/onboarding-modal'

const queryMocks = vi.hoisted(() => ({
  createProject: {
    isPending: false,
    mutateAsync: vi.fn(),
  },
  createTask: {
    isPending: false,
    isError: false,
    error: null,
    mutateAsync: vi.fn(),
    reset: vi.fn(),
  },
  tasks: [
    {
      id: 'task-1',
      title: 'Inspect roof',
      description: null,
      status: 'open',
      priority: 1,
      dueAt: null,
      scheduledFor: null,
      completedAt: null,
      projectId: 'project-1',
      originDocumentId: null,
      originInteractionId: null,
      sourceRecordType: null,
      sourceRecordId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivedAt: null,
    },
    {
      id: 'task-2',
      title: 'Pay invoice',
      description: null,
      status: 'in_progress',
      priority: 2,
      dueAt: null,
      scheduledFor: null,
      completedAt: null,
      projectId: null,
      originDocumentId: null,
      originInteractionId: null,
      sourceRecordType: null,
      sourceRecordId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivedAt: null,
    },
    {
      id: 'task-done',
      title: 'Finished item',
      description: null,
      status: 'done',
      priority: 2,
      dueAt: null,
      scheduledFor: null,
      completedAt: '2026-01-02T00:00:00.000Z',
      projectId: 'project-1',
      originDocumentId: null,
      originInteractionId: null,
      sourceRecordType: null,
      sourceRecordId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      archivedAt: null,
    },
  ] satisfies Task[],
  health: {
    sources: [
      {
        slug: 'gmail_gws',
        name: 'Gmail',
        count: 42,
        latestAt: '2026-11-29T10:00:00.000Z',
        daysStale: 0.2,
        isRecurring: true,
      },
    ],
    staleSourceCount: 0,
    latestSyncAt: '2026-11-29T10:00:00.000Z',
    daysSinceLastSync: 0.2,
    embeddings: {
      totalChunks: 100,
      embeddedChunks: 100,
      coveragePct: 100,
    },
    staleOpenTasks: 0,
    latestBriefAt: '2026-11-29T08:00:00.000Z',
  } as BrainHealth,
}))

const routerMocks = vi.hoisted(() => ({
  route: { kind: 'today' } as Route,
  entryKey: 'entry-1',
  navigationType: 'initial' as 'initial' | 'push' | 'pop' | 'replace',
  navigate: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
}))

vi.mock('../routing/router', () => ({
  useRouter: () => ({
    route: routerMocks.route,
    navigate: routerMocks.navigate,
    back: routerMocks.back,
    forward: routerMocks.forward,
    canBack: false,
    canForward: true,
    entryKey: routerMocks.entryKey,
    navigationType: routerMocks.navigationType,
  }),
}))

vi.mock('../lib/queries', () => ({
  useEmbeddingsStatus: () => ({ data: { enabled: false } }),
  useActiveBrain: () => ({ data: { rootPath: '/test/brain' } }),
  useProjects: () => ({
    isLoading: false,
    data: [
      {
        id: 'project-1',
        name: 'House',
        status: 'active',
        kind: null,
        summary: null,
        notes: null,
        startedOn: null,
        targetDate: null,
        completedOn: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        archivedAt: null,
      },
    ],
  }),
  useTasks: () => ({
    isLoading: false,
    data: queryMocks.tasks,
  }),
  useBrainHealth: () => ({
    isLoading: false,
    data: queryMocks.health,
  }),
  useCreateProject: () => queryMocks.createProject,
  useCreateTask: () => queryMocks.createTask,
  useFirstRun: () => ({
    isLoading: false,
    data: true,
  }),
  useUpsertSelfProfile: () => ({ isPending: false, error: null, mutate: vi.fn() }),
  useCompleteFirstRun: () => ({
    isPending: false,
    mutate: vi.fn(),
  }),
}))

vi.mock('./brain-switcher', () => ({
  BrainSwitcher: () => <div data-testid="brain-switcher" />,
}))

vi.mock('./command-palette', () => ({
  CommandPalette: () => null,
}))

vi.mock('./first-run', () => ({
  FirstRun: () => null,
}))

vi.mock('./route-content', () => ({
  RouteContent: () => {
    const inspector = useInspector()
    const onboarding = useOnboardingModal()
    return (
      <div
        data-testid="route-content"
        data-inspector-ready={typeof inspector.openInspector === 'function'}
        data-onboarding-open={String(onboarding.open)}
        data-onboarding-step={String(onboarding.step)}
      >
        <WorkspaceToolbar title="Test route" controls={<button type="button">View options</button>} />
        <button type="button" onClick={() => onboarding.openOnboarding(3)}>
          Open onboarding step 3
        </button>
      </div>
    )
  },
}))

afterEach(() => {
  cleanup()
  resetCommands()
  localStorage.clear()
  vi.clearAllMocks()
  routerMocks.route = { kind: 'today' }
  routerMocks.entryKey = 'entry-1'
  routerMocks.navigationType = 'initial'
})

function renderShell(): RenderResult {
  return render(
    <UpdateProvider autoCheck={false}>
      <AppShell />
    </UpdateProvider>,
  )
}

describe('AppShell', () => {
  it('places Ask directly under Today in the sidebar and routes Ask to /chat', () => {
    renderShell()

    const nav = screen.getByRole('navigation')
    const navLabels = Array.from(nav.querySelectorAll('button')).map((button) =>
      button.textContent?.trim(),
    )

    expect(navLabels.indexOf('Ask')).toBe(navLabels.indexOf('Today') + 1)

    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    expect(routerMocks.navigate).toHaveBeenCalledWith({ kind: 'chat' })
  })

  it('marks only the active main navigation item as current and displays live task count', () => {
    renderShell()

    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('button', { name: 'Ask' }).getAttribute('aria-current')).toBeNull()
    const tasksButton = screen.getByRole('button', { name: /Tasks/ })
    expect(tasksButton.getAttribute('aria-current')).toBeNull()
    expect(tasksButton.textContent).toContain('2')
    expect(screen.getByRole('button', { name: 'Network' }).getAttribute('aria-current')).toBeNull()
  })

  it('marks a section ancestor as the current location, not the current page', () => {
    routerMocks.route = { kind: 'task', id: 'task-1' }
    renderShell()

    expect(screen.getByRole('button', { name: /Tasks/ }).getAttribute('aria-current')).toBe('location')
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-current')).toBeNull()
  })

  it('keeps Settings separate and before Back and Forward, even with the sidebar hidden', () => {
    renderShell()
    const controls = screen.getByRole('group', { name: 'Window controls' })
    const history = within(controls).getByRole('group', { name: 'History' })
    const settings = within(controls).getByRole('button', { name: 'Settings' })
    const toggle = within(controls).getByRole('button', { name: 'Hide sidebar' })
    expect(toggle.nextElementSibling).toBe(settings)
    expect(settings.nextElementSibling).toBe(history)
    expect(within(history).getAllByRole('button')).toEqual([
      screen.getByRole('button', { name: 'Back' }),
      screen.getByRole('button', { name: 'Forward' }),
    ])
    toggle.focus()
    fireEvent.click(toggle)
    expect(document.activeElement).toBe(toggle)
    fireEvent.click(settings)
    expect(routerMocks.navigate).toHaveBeenCalledWith({ kind: 'settings' })
    fireEvent.click(within(history).getByRole('button', { name: 'Forward' }))
    expect(routerMocks.forward).toHaveBeenCalledOnce()
  })

  it('puts route controls, search and creation in one toolbar outside the scrolling main', () => {
    renderShell()
    const toolbar = screen.getByRole('banner')
    expect(within(toolbar).getByRole('heading', { name: 'Test route' })).toBeDefined()
    const search = within(toolbar).getByRole('button', { name: 'Search or run a command' })
    const views = within(toolbar).getByRole('button', { name: 'View options' })
    const add = within(toolbar).getByRole('button', { name: 'New task' })
    expect(within(toolbar).getAllByRole('button')).toEqual([search, views, add])
    fireEvent.click(add)
    expect(screen.getByRole('dialog')).toBeDefined()
  })

  it('renders the sync health pill in the sidebar footer and mounts InspectorSheetProvider', () => {
    renderShell()

    const sidebar = screen.getByRole('complementary')
    const healthButton = screen.getByRole('button', { name: /Sync health: Synced today/ })
    const brainSwitcher = screen.getByTestId('brain-switcher')
    expect(healthButton.closest('aside')).toBe(sidebar)
    expect(within(sidebar).queryByRole('heading', { name: 'Local Brain' })).toBeNull()
    expect(within(sidebar).queryByRole('button', { name: 'Settings' })).toBeNull()
    const divider = within(sidebar).getByRole('separator')
    expect(divider.previousElementSibling?.contains(healthButton)).toBe(true)
    expect(divider.nextElementSibling).toBe(brainSwitcher)
    expect(screen.getByTestId('route-content').getAttribute('data-inspector-ready')).toBe('true')
  })

  it('resets fresh routes, restores history scroll, and focuses route content', () => {
    const view = renderShell()
    const main = screen.getByRole('main')
    fireEvent.scroll(main, { target: { scrollTop: 240 } })

    routerMocks.route = { kind: 'tasks' }
    routerMocks.entryKey = 'entry-2'
    routerMocks.navigationType = 'push'
    view.rerender(
      <UpdateProvider autoCheck={false}>
        <AppShell />
      </UpdateProvider>,
    )

    expect(main.scrollTop).toBe(0)
    expect(document.activeElement).toBe(main)

    fireEvent.scroll(main, { target: { scrollTop: 80 } })
    routerMocks.route = { kind: 'today' }
    routerMocks.entryKey = 'entry-1'
    routerMocks.navigationType = 'pop'
    view.rerender(
      <UpdateProvider autoCheck={false}>
        <AppShell />
      </UpdateProvider>,
    )

    expect(main.scrollTop).toBe(240)
  })

  it('keeps scroll and focus when a route is replaced in place', () => {
    const view = renderShell()
    const main = screen.getByRole('main')
    const control = screen.getAllByRole('button')[0]!
    fireEvent.scroll(main, { target: { scrollTop: 240 } })
    control.focus()

    // The same history entry, as when a tab updates its URL.
    routerMocks.route = { kind: 'tasks', view: 'stale' }
    routerMocks.navigationType = 'replace'
    view.rerender(
      <UpdateProvider autoCheck={false}>
        <AppShell />
      </UpdateProvider>,
    )

    expect(main.scrollTop).toBe(240)
    expect(document.activeElement).toBe(control)
  })

  describe('when the browser clamps the scroll offset to shorter content', () => {
    function renderScrolledShell() {
      const view = renderShell()
      const main = screen.getByRole('main')
      let top = 0
      let limit = 2_000
      // jsdom has no geometry. Model the browser: content height caps the offset,
      // including when a commit swaps in a shorter page.
      Object.defineProperty(main, 'scrollTop', {
        configurable: true,
        get: () => {
          top = Math.min(top, limit)
          return top
        },
        set: (value: number) => {
          top = Math.min(value, limit)
        },
      })
      fireEvent.scroll(main, { target: { scrollTop: 1_200 } })
      return {
        main,
        go: (route: Route, entryKey: string, type: 'push' | 'pop', contentLimit: number) => {
          limit = contentLimit
          routerMocks.route = route
          routerMocks.entryKey = entryKey
          routerMocks.navigationType = type
          view.rerender(
            <UpdateProvider autoCheck={false}>
              <AppShell />
            </UpdateProvider>,
          )
          // The browser reports the clamp or reset after the new page has painted.
          fireEvent.scroll(main)
        },
        loadContent: () => {
          limit = 2_000
          screen.getByTestId('route-content').append(document.createElement('div'))
        },
      }
    }

    it('restores a long page after visiting a short one, once its content has loaded', async () => {
      const { main, go, loadContent } = renderScrolledShell()

      go({ kind: 'person', id: 'p1' }, 'entry-2', 'push', 0)
      expect(main.scrollTop).toBe(0)

      go({ kind: 'today' }, 'entry-1', 'pop', 300)
      expect(main.scrollTop).toBe(300)
      loadContent()
      await waitFor(() => expect(main.scrollTop).toBe(1_200))
    })

    it('lets a user scroll supersede a pending restore', async () => {
      const { main, go, loadContent } = renderScrolledShell()
      go({ kind: 'person', id: 'p1' }, 'entry-2', 'push', 0)
      go({ kind: 'today' }, 'entry-1', 'pop', 300)

      fireEvent.scroll(main, { target: { scrollTop: 40 } })
      loadContent()
      await Promise.resolve()
      expect(main.scrollTop).toBe(40)
    })
  })

  it('navigates to Projects separately from expanding and collapsing its children and shows open task counts', () => {
    renderShell()

    const projects = screen.getByRole('button', { name: 'Projects' })
    const collapse = screen.getByRole('button', { name: 'Collapse projects' })
    expect(projects.nextElementSibling).toBe(collapse)

    const houseButton = screen.getByRole('button', { name: /House/ })
    expect(houseButton.textContent).toContain('1')

    fireEvent.click(projects)

    expect(routerMocks.navigate).toHaveBeenCalledWith({ kind: 'projects' })
    expect(screen.getByRole('button', { name: /House/ })).toBeDefined()
    expect(collapse.getAttribute('aria-expanded')).toBe('true')

    fireEvent.click(collapse)

    expect(screen.getByRole('button', { name: 'Expand projects' }).getAttribute('aria-expanded')).toBe('false')
    expect(projects.textContent).toBe('Projects')
    expect(screen.queryByRole('button', { name: /House/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDefined()
  })

  it('marks the project itself when visible and its section when collapsed', () => {
    routerMocks.route = { kind: 'project', id: 'project-1' }
    renderShell()

    const nav = within(screen.getByRole('navigation', { name: 'Primary' }))
    const projects = nav.getByRole('button', { name: 'Projects' })
    expect(projects.getAttribute('aria-current')).toBeNull()
    expect(nav.getByRole('button', { name: /House/ }).getAttribute('aria-current')).toBe('page')

    fireEvent.click(nav.getByRole('button', { name: 'Collapse projects' }))
    expect(projects.getAttribute('aria-current')).toBe('location')
    fireEvent.click(nav.getByRole('button', { name: 'Expand projects' }))
    expect(projects.getAttribute('aria-current')).toBeNull()
    expect(nav.getByRole('button', { name: /House/ }).getAttribute('aria-current')).toBe('page')
  })

  it('collapses and expands the sidebar via the toolbar button and persists to localStorage', () => {
    renderShell()

    expect(screen.getByRole('complementary')).toBeDefined()
    const hideButton = screen.getByRole('button', { name: 'Hide sidebar' })
    expect(hideButton.getAttribute('aria-expanded')).toBe('true')
    expect(hideButton.getAttribute('title')).toBe('Toggle sidebar (⌘\\)')

    fireEvent.click(hideButton)

    expect(screen.queryByRole('complementary')).toBeNull()
    expect(localStorage.getItem('layout.sidebarCollapsed')).toBe('true')
    const showButton = screen.getByRole('button', { name: 'Show sidebar' })
    expect(showButton.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(showButton)

    expect(screen.getByRole('complementary')).toBeDefined()
    expect(localStorage.getItem('layout.sidebarCollapsed')).toBe('false')
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).toBeDefined()
  })

  it('preserves Projects collapse state when hiding and showing the sidebar', () => {
    renderShell()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse projects' }))
    expect(screen.queryByRole('button', { name: /House/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }))
    expect(screen.queryByRole('complementary')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }))
    expect(screen.getByRole('button', { name: 'Expand projects' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: /House/ })).toBeNull()
  })

  it('toggles the sidebar with the ⌘\\ keyboard shortcut and restores persisted state', () => {
    registerAppCommands()
    renderShell()

    expect(screen.getByRole('complementary')).toBeDefined()
    fireEvent.keyDown(window, { key: '\\', metaKey: true })

    expect(screen.queryByRole('complementary')).toBeNull()
    expect(localStorage.getItem('layout.sidebarCollapsed')).toBe('true')

    cleanup()
    renderShell()
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show sidebar' })).toBeDefined()

    fireEvent.keyDown(window, { key: '\\', metaKey: true })
    expect(screen.getByRole('complementary')).toBeDefined()
    expect(localStorage.getItem('layout.sidebarCollapsed')).toBe('false')
  })

  it('requires an assistant before a fresh source setup shortcut', () => {
    renderShell()

    const content = screen.getByTestId('route-content')
    expect(content.getAttribute('data-onboarding-open')).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: 'Open onboarding step 3' }))

    expect(content.getAttribute('data-onboarding-open')).toBe('true')
    expect(content.getAttribute('data-onboarding-step')).toBe('2')
  })
})
