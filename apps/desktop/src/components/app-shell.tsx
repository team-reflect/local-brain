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
  Search,
  Settings,
  Sparkles,
  Users,
} from 'lucide-react'
import { isOpenTaskStatus } from '@local-brain/core'
import { useTasks } from '../lib/queries'
import { cn } from '../lib/utils'
import { controlClass, keycapClass } from '../lib/ui'
import { useAppShortcuts } from '../lib/commands/use-shortcuts'
import type { CommandContext } from '../lib/commands/types'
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

const HISTORY_BUTTON_CLASS =
  'inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent'

const SEARCH_TRIGGER_CLASS = cn(
  controlClass,
  'window-drag-control flex h-9 w-full cursor-text items-center gap-2 px-2.5 py-0 text-xs text-muted-foreground hover:text-foreground',
)

export function AppShell(): ReactNode {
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
  const tasks = useTasks()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [taskCreateOpen, setTaskCreateOpen] = useState(false)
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
  const context = useMemo<CommandContext>(
    () => ({ navigate, back, forward, openPalette, openTaskCreate }),
    [navigate, back, forward, openPalette, openTaskCreate],
  )
  useAppShortcuts(context)
  const settingsActive = activeSection === 'settings'
  const settingsCurrent = routesEqual(route, { kind: 'settings' })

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
      <div className="flex h-full min-h-0">
        <WindowDragRegion />
        <aside className="scrollbar-thin flex min-h-0 w-[216px] shrink-0 flex-col overflow-y-auto overscroll-contain border-r border-border bg-[hsl(var(--lb-sidebar))] py-4">
          <div aria-hidden className="h-9 shrink-0" />
          <nav className="flex flex-col gap-0.5 px-3 py-1.5">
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
                    'flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] font-medium transition-colors',
                    active
                      ? 'bg-secondary text-foreground'
                      : 'text-[hsl(var(--lb-ink-2))] hover:bg-secondary/60 hover:text-foreground',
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
                          ? 'bg-background/80 text-foreground'
                          : 'bg-secondary text-muted-foreground',
                      )}
                    >
                      {count}
                    </span>
                  ) : null}
                </button>
              )
            })}
            <div className="mt-2 border-t border-border/60 pt-2">
              <SidebarProjects
                activeSection={activeSection}
                route={route}
                openTaskCounts={openTaskCountsByProject}
              />
            </div>
          </nav>
          <div className="mt-auto" />
          <UpdateNotice />
          <SyncHealthPill />
          <div className="flex items-start gap-1 border-t border-border/60 px-3 pt-2">
            <BrainSwitcher />
            <button
              type="button"
              onClick={() => navigate({ kind: 'settings' })}
              aria-label="Settings"
              aria-current={settingsCurrent ? 'page' : settingsActive ? 'location' : undefined}
              title="Settings"
              className={cn(
                'inline-flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground',
                settingsActive ? 'bg-secondary text-foreground' : null,
              )}
            >
              <Settings className={cn('size-4', settingsActive ? 'text-primary' : 'text-muted-foreground')} />
            </button>
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          <header className="flex h-12 shrink-0 items-center justify-center border-b border-border px-4">
            <div className="flex w-[min(840px,100%)] items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <div className="absolute left-0 top-1/2 z-40 flex -translate-x-[calc(100%+0.5rem)] -translate-y-1/2 items-center gap-1">
                  <button
                    type="button"
                    onClick={back}
                    disabled={!canBack}
                    aria-label="Back"
                    className={HISTORY_BUTTON_CLASS}
                  >
                    <ChevronLeft className="size-4" />
                  </button>
                  <button
                    type="button"
                    onClick={forward}
                    disabled={!canForward}
                    aria-label="Forward"
                    className={HISTORY_BUTTON_CLASS}
                  >
                    <ChevronRight className="size-4" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={openPalette}
                  aria-label="Search or run a command"
                  className={SEARCH_TRIGGER_CLASS}
                >
                  <Search className="size-3.5 shrink-0" />
                  <span className="flex-1 truncate text-left">Search or ask anything…</span>
                  <kbd className={keycapClass}>⌘K</kbd>
                </button>
              </div>
            </div>
          </header>
          <main
            ref={mainRef}
            tabIndex={-1}
            aria-label={`${activeSection} workspace`}
            className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-7 py-6 focus:outline-none"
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
