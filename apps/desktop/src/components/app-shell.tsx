import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  ListTodo,
  PanelLeft,
  Search,
  Settings,
  Sparkles,
  Users,
} from 'lucide-react'
import { isOpenTaskStatus } from '@local-brain/core'
import { useTasks } from '../lib/queries'
import { cn } from '../lib/utils'
import { keycapClass } from '../lib/ui'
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
import { WindowDragRegion } from './window-drag-region'

interface NavItem {
  section: string
  label: string
  icon: ComponentType<{ className?: string }>
  route: Route
}

const NAV: readonly NavItem[] = [
  { section: 'today', label: 'Today', icon: CalendarDays, route: { kind: 'today' } },
  { section: 'chat', label: 'Ask', icon: Sparkles, route: { kind: 'chat' } },
  { section: 'tasks', label: 'Tasks', icon: ListTodo, route: { kind: 'tasks' } },
  { section: 'network', label: 'Network', icon: Users, route: { kind: 'network', tab: 'graph' } },
]

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'layout.sidebarCollapsed'

const TOOLBAR_ICON_BUTTON_CLASS =
  'pointer-events-auto window-drag-control inline-flex size-8 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.97] disabled:opacity-35 disabled:hover:bg-transparent disabled:active:scale-100'

const SEARCH_TRIGGER_CLASS =
  'lb-glass-input pointer-events-auto window-drag-control flex h-8 w-full cursor-default select-none items-center gap-2 rounded-lg px-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground'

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
    canBack,
    canForward,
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
  const previousEntryKeyRef = useRef(entryKey)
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
  const settingsActive = activeSection === 'settings'
  const settingsCurrent = routesEqual(route, { kind: 'settings' })
  const needsTrafficLightClearance = sidebarCollapsed && hasMacosTitleBarOverlay

  // The shell owns this route scroll container. Fresh entries start at the top;
  // browser Back/Forward restores the position previously held by that entry.
  // Focus follows navigation without scrolling again so keyboard and screen-
  // reader users land in the newly rendered route content.
  useLayoutEffect(() => {
    const main = mainRef.current
    if (!main) return

    const previousEntryKey = previousEntryKeyRef.current
    if (previousEntryKey !== entryKey) {
      scrollPositionsRef.current.set(previousEntryKey, {
        left: main.scrollLeft,
        top: main.scrollTop,
      })
    }

    const restored = navigationType === 'pop'
      ? scrollPositionsRef.current.get(entryKey)
      : undefined
    main.scrollLeft = restored?.left ?? 0
    main.scrollTop = restored?.top ?? 0
    previousEntryKeyRef.current = entryKey

    if (routeFocusReadyRef.current) {
      main.focus({ preventScroll: true })
    } else {
      routeFocusReadyRef.current = true
    }
  }, [entryKey, navigationType])

  return (
    <InspectorSheetProvider>
      <div className={cn('relative flex h-full min-h-0', hasMacosTitleBarOverlay && 'lb-window-rim')}>
        <WindowDragRegion />
        {!sidebarCollapsed ? (
          <aside className="lb-sidebar-surface flex min-h-0 w-[216px] shrink-0 select-none flex-col pt-4">
            <div aria-hidden className="h-8 shrink-0" />
            <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-1">
              <nav className="flex flex-col gap-0.5">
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
                      className={cn(
                        'flex cursor-default select-none items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] font-medium transition-colors',
                        active
                          ? 'lb-nav-active text-foreground'
                          : 'text-[hsl(var(--lb-ink-2))] hover:bg-foreground/[0.05] hover:text-foreground',
                      )}
                    >
                      <Icon
                        className={cn(
                          'size-4 shrink-0',
                          active ? 'text-primary' : 'text-muted-foreground',
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {count > 0 ? (
                        <span
                          aria-label={`${count} active ${count === 1 ? 'task' : 'tasks'}`}
                          className={cn(
                            'shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums',
                            active
                              ? 'bg-foreground/[0.08] text-foreground'
                              : 'bg-foreground/[0.05] text-muted-foreground',
                          )}
                        >
                          {count}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
                <div className="mt-2 border-t border-sidebar-divider pt-2">
                  <SidebarProjects
                    activeSection={activeSection}
                    route={route}
                    openTaskCounts={openTaskCountsByProject}
                    open={projectsOpen}
                    onOpenChange={setProjectsOpen}
                  />
                </div>
              </nav>
            </div>
            <div className="shrink-0 pt-1">
              <UpdateNotice />
              <SyncHealthPill />
              <div className="flex items-start gap-1 border-t border-sidebar-divider px-2.5 py-2">
                <BrainSwitcher />
                <button
                  type="button"
                  onClick={() => navigate({ kind: 'settings' })}
                  aria-label="Settings"
                  aria-current={settingsCurrent ? 'page' : settingsActive ? 'location' : undefined}
                  title="Settings"
                  className={cn(
                    'inline-flex size-9 shrink-0 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-colors',
                    settingsActive
                      ? 'lb-nav-active text-foreground'
                      : 'hover:bg-foreground/[0.06] hover:text-foreground',
                  )}
                >
                  <Settings className={cn('size-4', settingsActive ? 'text-primary' : 'text-muted-foreground')} />
                </button>
              </div>
            </div>
          </aside>
        ) : null}

        <div className="lb-canvas-surface flex min-h-0 min-w-0 flex-1 flex-col">
          <header
            data-tauri-drag-region={hasMacosTitleBarOverlay ? '' : undefined}
            className={cn(
              'lb-topbar-surface relative z-30 flex h-12 shrink-0 items-center justify-center transition-[padding] duration-150',
              needsTrafficLightClearance
                ? 'pl-[188px] pr-4 lg:px-[188px]'
                : 'pl-[124px] pr-4 lg:px-[124px]',
            )}
          >
            <div
              className={cn(
                'pointer-events-none absolute inset-y-0 left-0 z-40 flex items-center gap-0.5 transition-[padding] duration-150',
                needsTrafficLightClearance ? 'pl-[76px]' : 'pl-3',
              )}
            >
              <button
                type="button"
                onClick={toggleSidebar}
                aria-label={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'}
                aria-expanded={!sidebarCollapsed}
                title="Toggle sidebar (⌘\)"
                className={TOOLBAR_ICON_BUTTON_CLASS}
              >
                <PanelLeft className="size-4" />
              </button>
              <button
                type="button"
                onClick={back}
                disabled={!canBack}
                aria-label="Back"
                title="Back (⌘[)"
                className={TOOLBAR_ICON_BUTTON_CLASS}
              >
                <ChevronLeft className="size-4" />
              </button>
              <button
                type="button"
                onClick={forward}
                disabled={!canForward}
                aria-label="Forward"
                title="Forward (⌘])"
                className={TOOLBAR_ICON_BUTTON_CLASS}
              >
                <ChevronRight className="size-4" />
              </button>
            </div>
            <div className="pointer-events-none flex w-full max-w-[560px] items-center">
              <button
                type="button"
                onClick={openPalette}
                aria-label="Search or run a command"
                className={SEARCH_TRIGGER_CLASS}
              >
                <Search className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 truncate text-left">Search or ask anything…</span>
                <kbd className={keycapClass}>⌘K</kbd>
              </button>
            </div>
          </header>
          <main
            ref={mainRef}
            tabIndex={-1}
            aria-label={`${activeSection} workspace`}
            className="min-h-0 flex-1 overflow-y-auto px-7 py-6 focus:outline-none"
          >
            <RouteContent route={route} />
          </main>
        </div>

        <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} context={context} />
        <TaskCreateDialog
          open={taskCreateOpen}
          onClose={() => setTaskCreateOpen(false)}
          onCreated={(id) => navigate({ kind: 'task', id })}
        />
        <FirstRun />
      </div>
    </InspectorSheetProvider>
  )
}
