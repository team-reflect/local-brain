import {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import { ArrowUpRight, X } from 'lucide-react'
import type { LinkedRecord, LiveCalendarEvent, RecordKind } from '@local-brain/core'
import { useBlockingModal } from '../lib/commands/use-blocking-modal'
import { routeForRecord, type Route } from '../routing/route'
import { useRouter } from '../routing/router'
import { Loading } from './loading'
import { Drawer, DrawerContent, DrawerTitle } from './ui/drawer'

/** Persisted record kinds supported by the unified slide-over inspector sheet. */
export type InspectorTargetKind =
  | 'task'
  | 'person'
  | 'organization'
  | 'document'
  | 'interaction'
  | 'project'

/** Persisted SQLite record target displayed in the slide-over inspector sheet. */
export interface InspectorRecordTarget {
  kind: InspectorTargetKind
  id: string
}

/** Live ephemeral EventKit calendar event target displayed in the inspector sheet. */
export interface InspectorCalendarEventTarget {
  kind: 'calendar-event'
  id: string
  event: LiveCalendarEvent
}

/** Active target displayed in the slide-over inspector sheet. */
export type InspectorTarget = InspectorRecordTarget | InspectorCalendarEventTarget

/** Optional custom renderer override for a persisted record kind inside {@link InspectorSheetProvider}. */
export type InspectorRenderer = (id: string) => ReactNode
/** Optional custom renderer override for a live calendar event inside {@link InspectorSheetProvider}. */
export type InspectorCalendarEventRenderer = (event: LiveCalendarEvent) => ReactNode
export type InspectorRenderers = Partial<Record<InspectorTargetKind, InspectorRenderer>> & {
  'calendar-event'?: InspectorCalendarEventRenderer
}

/** Context value returned by {@link useInspector}. */
export interface InspectorContextValue {
  target: InspectorTarget | null
  openInspector: (target: InspectorTarget) => void
  closeInspector: () => void
}

const KIND_LABELS: Record<InspectorTarget['kind'], string> = {
  task: 'Task',
  person: 'Person',
  organization: 'Organization',
  document: 'Document',
  interaction: 'Interaction',
  project: 'Project',
  'calendar-event': 'Calendar event',
}

const CalendarEventDetailLazy = lazy(() =>
  import('../surfaces/detail/calendar-event').then((module) => ({
    default: module.CalendarEventDetail,
  })),
)

const DEFAULT_DETAIL_COMPONENTS: Record<
  InspectorTargetKind,
  ComponentType<{ id: string }>
> = {
  task: lazy(() =>
    import('../surfaces/detail/task').then((module) => ({ default: module.TaskDetail })),
  ),
  person: lazy(() =>
    import('../surfaces/detail/person').then((module) => ({ default: module.PersonDetail })),
  ),
  organization: lazy(() =>
    import('../surfaces/detail/organization').then((module) => ({
      default: module.OrganizationDetail,
    })),
  ),
  document: lazy(() =>
    import('../surfaces/detail/document').then((module) => ({ default: module.DocumentDetail })),
  ),
  interaction: lazy(() =>
    import('../surfaces/detail/interaction').then((module) => ({
      default: module.InteractionDetail,
    })),
  ),
  project: lazy(() =>
    import('../surfaces/detail/project').then((module) => ({ default: module.ProjectDetail })),
  ),
}

const NOOP_CONTEXT: InspectorContextValue = {
  target: null,
  openInspector: () => {},
  closeInspector: () => {},
}

const InspectorContext = createContext<InspectorContextValue>(NOOP_CONTEXT)

const INSPECTABLE_KINDS = new Set<InspectorTargetKind>([
  'task',
  'person',
  'organization',
  'document',
  'interaction',
  'project',
])

/** Narrow a {@link RecordKind} to an {@link InspectorTargetKind}, or `null` if not inspectable. */
export function toInspectorKind(kind: RecordKind): InspectorTargetKind | null {
  return INSPECTABLE_KINDS.has(kind as InspectorTargetKind)
    ? (kind as InspectorTargetKind)
    : null
}

/** Open a linked record in the slide-over inspector when supported, falling back to routing. */
export function openLinkedRecord(
  record: LinkedRecord,
  openInspector: (target: InspectorTarget) => void,
  navigate: (route: Route) => void,
): void {
  const kind = toInspectorKind(record.kind)
  if (kind) {
    openInspector({ kind, id: record.id })
    return
  }
  const route = routeForRecord(record.kind, record.id)
  if (route) navigate(route)
}

/** Convert an {@link InspectorTarget} to its full-page {@link Route}, or `null` for ephemeral live items. */
export function routeForInspectorTarget(target: InspectorTarget): Route | null {
  switch (target.kind) {
    case 'task':
      return { kind: 'task', id: target.id }
    case 'person':
      return { kind: 'person', id: target.id }
    case 'organization':
      return { kind: 'organization', id: target.id }
    case 'document':
      return { kind: 'document', id: target.id }
    case 'interaction':
      return { kind: 'interaction', id: target.id }
    case 'project':
      return { kind: 'project', id: target.id }
    case 'calendar-event':
      return null
  }
}

/**
 * Provides the unified right-hand slide-over inspector sheet across every
 * surface in {@link AppShell}. Call {@link useInspector} from any surface to
 * inspect a record without losing scroll or list context, then click Expand ↗
 * to promote it to a full route.
 */
export function InspectorSheetProvider({
  children,
  renderers,
}: {
  children: ReactNode
  renderers?: InspectorRenderers
}): ReactNode {
  const { navigate, entryKey } = useRouter()
  const [target, setTarget] = useState<InspectorTarget | null>(null)
  const previousEntryKeyRef = useRef(entryKey)

  useBlockingModal(target !== null)

  const openInspector = useCallback((next: InspectorTarget) => {
    setTarget(next)
  }, [])

  const closeInspector = useCallback(() => {
    setTarget(null)
  }, [])

  // Close the sheet when a full route navigation occurs so the new destination
  // is immediately visible.
  useEffect(() => {
    if (previousEntryKeyRef.current !== entryKey) {
      previousEntryKeyRef.current = entryKey
      setTarget(null)
    }
  }, [entryKey])

  const expandTarget = useCallback(() => {
    if (!target) return
    const destination = routeForInspectorTarget(target)
    if (!destination) return
    setTarget(null)
    navigate(destination)
  }, [navigate, target])

  const value = useMemo<InspectorContextValue>(
    () => ({ target, openInspector, closeInspector }),
    [target, openInspector, closeInspector],
  )

  return (
    <InspectorContext.Provider value={value}>
      {children}
      <Drawer
        open={target !== null}
        direction="right"
        onOpenChange={(next) => {
          if (!next) closeInspector()
        }}
      >
        <DrawerContent
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            if (!isEditableControl(event.target)) return
            // The first Escape leaves the field; the next one closes the sheet.
            event.preventDefault()
            event.target.blur()
          }}
          className="h-full max-h-full rounded-none rounded-l-2xl text-card-foreground data-[vaul-drawer-direction=right]:w-[520px] data-[vaul-drawer-direction=right]:max-w-[92vw] data-[vaul-drawer-direction=right]:sm:max-w-[92vw]"
        >
          {target ? (
            <>
              <DrawerTitle className="sr-only">
                {KIND_LABELS[target.kind]} inspector
              </DrawerTitle>
              <div className="flex h-10 shrink-0 cursor-default select-none items-center justify-between gap-2 border-b border-border/70 bg-foreground/[0.02] px-5">
                <span className="text-xs font-medium text-muted-foreground">
                  {KIND_LABELS[target.kind]}
                </span>
                <div className="flex items-center gap-1">
                  {routeForInspectorTarget(target) !== null ? (
                    <button
                      type="button"
                      onClick={expandTarget}
                      aria-label="Expand to full page"
                      className="inline-flex h-7 cursor-default select-none items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985]"
                    >
                      <span>Expand</span>
                      <ArrowUpRight aria-hidden className="size-3.5" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={closeInspector}
                    aria-label="Close inspector"
                    title="Close (Esc)"
                    className="inline-flex size-7 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985]"
                  >
                    <X aria-hidden className="size-4" />
                  </button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                <InspectorBody key={`${target.kind}:${target.id}`} target={target} renderers={renderers} />
              </div>
            </>
          ) : null}
        </DrawerContent>
      </Drawer>
    </InspectorContext.Provider>
  )
}

function isEditableControl(target: EventTarget | null): target is HTMLElement {
  return (
    target instanceof HTMLElement &&
    target.matches(
      'textarea, select, input:not([type="checkbox"], [type="radio"], [type="button"]), [contenteditable="true"]',
    )
  )
}

function InspectorBody({
  target,
  renderers,
}: {
  target: InspectorTarget
  renderers?: InspectorRenderers | undefined
}): ReactNode {
  if (target.kind === 'calendar-event') {
    const customCalendarRenderer = renderers?.['calendar-event']
    if (customCalendarRenderer) {
      return customCalendarRenderer(target.event)
    }
    return (
      <Suspense fallback={<Loading />}>
        <CalendarEventDetailLazy event={target.event} />
      </Suspense>
    )
  }

  const customRenderer = renderers?.[target.kind]
  if (customRenderer) {
    return customRenderer(target.id)
  }

  const DetailComponent = DEFAULT_DETAIL_COMPONENTS[target.kind]
  return (
    <Suspense fallback={<Loading />}>
      <DetailComponent id={target.id} />
    </Suspense>
  )
}

/**
 * Access the active inspector sheet state and controls (`target`,
 * `openInspector`, `closeInspector`). Returns a safe no-op implementation when
 * rendered outside {@link InspectorSheetProvider} (for example, isolated tests).
 */
export function useInspector(): InspectorContextValue {
  return useContext(InspectorContext)
}
