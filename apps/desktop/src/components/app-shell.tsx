import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import { CalendarDays, MessageCircle, Plus, Search, SquareCheckBig, UsersRound } from 'lucide-react'
import { isOpenTaskStatus } from '@local-brain/core'
import { useTasks } from '../lib/queries'
import { cn } from '../lib/utils'
import { hasMacosTitleBarOverlay } from '../lib/window-chrome'
import { useAppShortcuts } from '../lib/commands/use-shortcuts'
import type { CommandContext } from '../lib/commands/types'
import { OnboardingModalProvider, useOnboardingModal } from '../providers/onboarding-modal'
import { routesEqual, sectionForRoute, type Route } from '../routing/route'
import { useRouter } from '../routing/router'
import { BrainSwitcher } from './brain-switcher'
import { CommandPalette } from './command-palette'
import { FirstRun } from './first-run'
import { InspectorSheetProvider } from './inspector-sheet'
import { RouteContent } from './route-content'
import { SidebarProjects } from './sidebar-projects'
import { SyncHealthPill } from './sync-health-pill'
import { TaskCreateDialog } from './task-create-dialog'
import { UpdateNotice } from './update-notice'
import { WindowControls } from './window-controls'
import { WindowDragRegion } from './window-drag-region'
import { ToolbarSlots } from './workspace-toolbar'

interface NavItem {
  section: string
  label: string
  icon: ComponentType<{ className?: string }>
  route: Route
}

const NAV: readonly NavItem[] = [
  { section: 'today', label: 'Today', icon: CalendarDays, route: { kind: 'today' } },
  { section: 'chat', label: 'Ask', icon: MessageCircle, route: { kind: 'chat' } },
  { section: 'tasks', label: 'Tasks', icon: SquareCheckBig, route: { kind: 'tasks' } },
  { section: 'network', label: 'Network', icon: UsersRound, route: { kind: 'network', tab: 'graph' } },
]

const RECORD_TITLES: Partial<Record<Route['kind'], string>> = {
  task: 'Task',
  document: 'Document',
  interaction: 'Interaction',
  asset: 'Asset',
}

/** How long Back/Forward keeps waiting for content tall enough to restore the offset. */
const SCROLL_RESTORE_WINDOW_MS = 2_000

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'layout.sidebarCollapsed'

function readSidebarCollapsed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

function writeSidebarCollapsed(collapsed: boolean): void {
  try {
    globalThis.localStorage?.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(collapsed))
  } catch {
    // Best effort: state still updates for the current session.
  }
}

export function AppShell(): ReactNode {
  return (
    <OnboardingModalProvider>
      <AppShellInner />
    </OnboardingModalProvider>
  )
}

function AppShellInner(): ReactNode {
  const {
    route,
    navigate,
    back,
    forward,
    entryKey,
    navigationType,
  } = useRouter()
  const { openOnboarding } = useOnboardingModal()
  const tasks = useTasks()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [taskCreateOpen, setTaskCreateOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => readSidebarCollapsed())
  const [projectsOpen, setProjectsOpen] = useState(true)
  const mainRef = useRef<HTMLElement>(null)
  const scrollPositionsRef = useRef(new Map<string, { left: number; top: number }>())
  const routeFocusReadyRef = useRef(false)
  const activeSection = sectionForRoute(route)

  const { activeTaskCount, openTaskCountsByProject } = useMemo(() => {
    const countsByProject = new Map<string, number>()
    let activeTotal = 0
    for (const task of tasks.data ?? []) {
      if (task.archivedAt || !isOpenTaskStatus(task.status)) continue
      activeTotal += 1
      if (task.projectId) {
        countsByProject.set(task.projectId, (countsByProject.get(task.projectId) ?? 0) + 1)
      }
    }
    return { activeTaskCount: activeTotal, openTaskCountsByProject: countsByProject }
  }, [tasks.data])

  const openPalette = useCallback(() => setPaletteOpen(true), [])
  const openTaskCreate = useCallback(() => setTaskCreateOpen(true), [])
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((current) => {
      const next = !current
      writeSidebarCollapsed(next)
      return next
    })
  }, [])
  const context = useMemo<CommandContext>(
    () => ({ navigate, back, forward, openPalette, openTaskCreate, openOnboarding, toggleSidebar }),
    [navigate, back, forward, openPalette, openTaskCreate, openOnboarding, toggleSidebar],
  )
  useAppShortcuts(context)
  const [heading, setHeading] = useState<HTMLDivElement | null>(null)
  const [actions, setActions] = useState<HTMLDivElement | null>(null)
  const slots = useMemo(() => ({ heading, actions }), [heading, actions])

  // The effects below run once per history entry. `replace` updates the entry on
  // screen (a tab, a canonical URL) without going anywhere, so it must not move the
  // user's scroll position or focus.
  const navigationTypeRef = useRef(navigationType)
  useLayoutEffect(() => {
    navigationTypeRef.current = navigationType
  }, [navigationType])

  // The shell owns this route scroll container. Fresh entries start at the top;
  // browser Back/Forward restores the position previously held by that entry.
  // Offsets are saved as the user scrolls: by the time a new entry commits, the
  // browser has already clamped the old offset to the new content.
  useLayoutEffect(() => {
    const main = mainRef.current
    if (!main) return

    const positions = scrollPositionsRef.current
    const restored = navigationTypeRef.current === 'pop' ? positions.get(entryKey) : undefined
    const target = restored ?? { left: 0, top: 0 }
    let clamped: number | null = null
    let deadline: number | undefined
    const content = new MutationObserver(() => restore())
    const stop = (): void => {
      content.disconnect()
      window.clearTimeout(deadline)
      clamped = null
    }
    const restore = (): void => {
      main.scrollLeft = target.left
      main.scrollTop = target.top
      if (main.scrollTop >= target.top - 1) stop()
      else clamped = main.scrollTop
    }
    const save = (): void => {
      // A clamped restore is not where the user left this entry.
      if (main.scrollTop === clamped) return
      if (clamped !== null) stop()
      positions.set(entryKey, { left: main.scrollLeft, top: main.scrollTop })
    }

    restore()
    if (clamped !== null) {
      // The route is often still loading, so retry as its content arrives.
      content.observe(main, { childList: true, subtree: true, characterData: true })
      deadline = window.setTimeout(stop, SCROLL_RESTORE_WINDOW_MS)
    }
    main.addEventListener('scroll', save)
    return () => {
      stop()
      main.removeEventListener('scroll', save)
    }
  }, [entryKey])

  // Focus follows navigation without scrolling again so keyboard and screen-
  // reader users land in the newly rendered route content.
  useLayoutEffect(() => {
    if (routeFocusReadyRef.current) {
      mainRef.current?.focus({ preventScroll: true })
    } else {
      routeFocusReadyRef.current = true
    }
  }, [entryKey])

  return (
    <InspectorSheetProvider>
      <div
        className={cn('lb-shell', hasMacosTitleBarOverlay && 'lb-window-rim')}
        data-collapsed={sidebarCollapsed}
      >
        <WindowDragRegion />
        <WindowControls collapsed={sidebarCollapsed} onToggle={toggleSidebar} />
        {!sidebarCollapsed ? (
          <aside className="lb-sidebar flex min-h-0 flex-col select-none">
            <div className="scrollbar-none min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <nav aria-label="Primary" className="flex flex-col gap-px px-2.5 pb-1">
                {NAV.map((item) => {
                  const Icon = item.icon
                  const active = item.section === activeSection
                  const current = routesEqual(item.route, route)
                  const count = item.section === 'tasks' ? activeTaskCount : 0
                  return (
                    <button
                      key={item.section}
                      type="button"
                      onClick={() => navigate(item.route)}
                      aria-current={current ? 'page' : active ? 'location' : undefined}
                      className="lb-sidebar-row"
                    >
                      <Icon className="size-[17px]" />
                      <span className="truncate">{item.label}</span>
                      {count > 0 ? (
                        <span
                          aria-label={`${count} active ${count === 1 ? 'task' : 'tasks'}`}
                          className="lb-sidebar-count"
                        >
                          {count}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
                <SidebarProjects
                  route={route}
                  openTaskCounts={openTaskCountsByProject}
                  open={projectsOpen}
                  onOpenChange={setProjectsOpen}
                />
              </nav>
            </div>
            <footer className="shrink-0 px-2.5 pt-1 pb-2.5">
              <UpdateNotice />
              <SyncHealthPill />
              <hr className="lb-sidebar-divider" />
              <BrainSwitcher />
            </footer>
          </aside>
        ) : null}

        <div className="lb-canvas-surface">
          <header
            data-tauri-drag-region={hasMacosTitleBarOverlay ? '' : undefined}
            className="lb-topbar-surface"
          >
            <div ref={setHeading} className="contents" />
            {route.kind === 'settings' ? (
              <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
            ) : null}
            {RECORD_TITLES[route.kind] ? (
              <span className="text-lg font-semibold">{RECORD_TITLES[route.kind]}</span>
            ) : null}
            <button
              type="button"
              onClick={openPalette}
              aria-label="Search or run a command"
              title="Search or run a command (⌘K)"
              className="lb-search-trigger"
            >
              <Search aria-hidden className="size-[17px] shrink-0" />
              <span className="flex-1 text-left">Search</span>
              <kbd className="font-sans text-xs">⌘K</kbd>
            </button>
            <div ref={setActions} className="contents" />
            {route.kind === 'today' ? (
              <button type="button" className="lb-toolbar-action" title="New task" aria-label="New task" onClick={openTaskCreate}>
                <Plus aria-hidden size={20} />
              </button>
            ) : null}
          </header>
          <main
            ref={mainRef}
            tabIndex={-1}
            aria-label={`${activeSection} workspace`}
            className="lb-workspace min-h-0 flex-1 overflow-y-auto focus:outline-none"
          >
            <ToolbarSlots.Provider value={slots}>
              <RouteContent route={route} />
            </ToolbarSlots.Provider>
          </main>
        </div>

        <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} context={context} />
        <TaskCreateDialog
          compact={route.kind === 'today' || route.kind === 'tasks'}
          open={taskCreateOpen}
          onClose={() => setTaskCreateOpen(false)}
          onCreated={(id) => navigate({ kind: 'task', id })}
        />
        <FirstRun />
      </div>
    </InspectorSheetProvider>
  )
}
