import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { Button } from '../../components/button'
import { EmptyState } from '../../components/empty-state'
import { useInspector } from '../../components/inspector-sheet'
import { Loading } from '../../components/loading'
import { PageHead } from '../../components/page-head'
import { QueryError } from '../../components/query-error'
import { blockingModalOpen } from '../../lib/commands/modal-guard'
import { useGraph } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { GraphCanvas } from './graph-canvas'
import { GraphControlDock } from './graph-dock'
import {
  centerViewportOnNode,
  clientDeltaToGraphDelta,
  clientPointToGraphPoint,
  zoomViewportAroundPoint,
  type GraphViewport,
} from './graph-geometry'
import type { PositionedNode } from './graph-layout'
import {
  ALL_KINDS,
  DEFAULT_VISIBLE_KINDS,
  HIDDEN_NODE_KINDS,
  KIND_LABEL,
  filterGraphForView,
  inspectorTargetForNode,
  type VisibleGraphFilterKind,
  type VisibleGraphNodeKind,
} from './graph-nodes'
import { useAsyncGraphLayout } from './use-async-graph-layout'

const DEFAULT_VIEWPORT: GraphViewport = { offsetX: 0, offsetY: 0, scale: 1 }
const DRAG_CLICK_THRESHOLD = 3

interface GraphDragState {
  pointerId: number
  clientX: number
  clientY: number
  totalDistance: number
  /** Whether we've taken pointer capture yet (deferred until an actual drag). */
  captured: boolean
}

export function GraphSurface({
  showHeader = true,
  className,
}: {
  showHeader?: boolean
  className?: string
} = {}): ReactNode {
  const { target: inspectorTarget, openInspector } = useInspector()
  const graph = useGraph()
  const [visibleKinds, setVisibleKinds] = useState<ReadonlySet<VisibleGraphFilterKind>>(
    () => new Set(DEFAULT_VISIBLE_KINDS),
  )
  const [showUnlinked, setShowUnlinked] = useState(false)
  const [viewport, setViewport] = useState<GraphViewport>(DEFAULT_VIEWPORT)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const dragRef = useRef<GraphDragState | null>(null)
  const suppressNextNodeClickRef = useRef(false)
  const suppressClickTimerRef = useRef<ReturnType<typeof window.setTimeout> | null>(null)
  const hadInspectorTargetRef = useRef(false)

  const presentKinds = useMemo(() => {
    if (!graph.data) return [] as VisibleGraphFilterKind[]
    const seen = new Set<VisibleGraphFilterKind>()
    for (const node of graph.data.nodes) {
      if (!HIDDEN_NODE_KINDS.has(node.kind) && node.kind in KIND_LABEL) {
        seen.add(node.kind as VisibleGraphNodeKind)
      }
    }
    if (graph.data.edges.some((edge) => edge.kind === 'interaction')) seen.add('interaction')
    return ALL_KINDS.filter((kind) => seen.has(kind))
  }, [graph.data])

  const filteredView = useMemo(() => {
    if (!graph.data) return null
    return filterGraphForView(graph.data, visibleKinds, showUnlinked)
  }, [graph.data, visibleKinds, showUnlinked])

  const filteredGraph = filteredView?.filtered ?? null
  const unlinkedCount = filteredView?.unlinkedCount ?? 0

  const layoutState = useAsyncGraphLayout(filteredGraph)
  const layout = layoutState.layout

  // Precompute 1-hop adjacency map for fast hover spotlighting.
  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>()
    if (!layout) return map
    for (const edge of layout.edges) {
      const sourceSet = map.get(edge.source.id) ?? new Set<string>()
      sourceSet.add(edge.target.id)
      map.set(edge.source.id, sourceSet)

      const targetSet = map.get(edge.target.id) ?? new Set<string>()
      targetSet.add(edge.source.id)
      map.set(edge.target.id, targetSet)
    }
    return map
  }, [layout])

  const spotlightNodes = useMemo<ReadonlySet<string> | null>(() => {
    if (!hoveredNodeId) return null
    const set = new Set<string>([hoveredNodeId])
    const neighbors = adjacency.get(hoveredNodeId)
    if (neighbors) {
      for (const neighborId of neighbors) set.add(neighborId)
    }
    return set
  }, [adjacency, hoveredNodeId])

  useEffect(() => {
    if (!filteredGraph) return
    if (selectedNodeId && !filteredGraph.nodes.some((node) => node.id === selectedNodeId)) {
      setSelectedNodeId(null)
    }
    if (hoveredNodeId && !filteredGraph.nodes.some((node) => node.id === hoveredNodeId)) {
      setHoveredNodeId(null)
    }
  }, [filteredGraph, hoveredNodeId, selectedNodeId])

  useEffect(() => {
    if (inspectorTarget !== null) {
      hadInspectorTargetRef.current = true
      return
    }
    if (hadInspectorTargetRef.current) {
      hadInspectorTargetRef.current = false
      setSelectedNodeId(null)
    }
  }, [inspectorTarget])

  useEffect(() => {
    if (!selectedNodeId) return undefined
    const handleKey = (event: globalThis.KeyboardEvent): void => {
      if (blockingModalOpen()) return
      if (event.key === 'Escape') setSelectedNodeId(null)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [selectedNodeId])

  useEffect(() => {
    return () => {
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current)
        suppressClickTimerRef.current = null
      }
    }
  }, [])

  const toggleKind = useCallback((kind: VisibleGraphFilterKind): void => {
    setVisibleKinds((current) => {
      const next = new Set(current)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  }, [])

  const resetFilters = useCallback((): void => {
    setVisibleKinds(new Set(DEFAULT_VISIBLE_KINDS))
    setShowUnlinked(false)
  }, [])

  // Install non-passive wheel listener before paint so the first wheel event cannot slip through.
  useLayoutEffect(() => {
    const svg = svgRef.current
    if (!svg || !layout) return undefined

    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const cursor = clientPointToGraphPoint(svg, layout, event.clientX, event.clientY)
      if (!cursor) return
      const zoomFactor = Math.exp(-event.deltaY * 0.001)
      setViewport((current) =>
        zoomViewportAroundPoint(current, cursor, current.scale * zoomFactor),
      )
    }

    svg.addEventListener('wheel', handleWheel, { passive: false })
    return () => svg.removeEventListener('wheel', handleWheel)
  }, [layout])

  const handlePointerDown = useCallback((event: ReactPointerEvent<SVGSVGElement>): void => {
    if (event.button > 0) return
    dragRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      totalDistance: 0,
      captured: false,
    }
  }, [])

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>): void => {
      if (!layout) return
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      const clientDeltaX = event.clientX - drag.clientX
      const clientDeltaY = event.clientY - drag.clientY
      if (clientDeltaX === 0 && clientDeltaY === 0) return
      const graphDelta = clientDeltaToGraphDelta(
        event.currentTarget,
        layout,
        clientDeltaX,
        clientDeltaY,
      )
      if (!graphDelta) return
      const totalDistance =
        drag.totalDistance + Math.hypot(Math.abs(clientDeltaX), Math.abs(clientDeltaY))
      let captured = drag.captured
      if (!captured && totalDistance > DRAG_CLICK_THRESHOLD) {
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          event.currentTarget.setPointerCapture(event.pointerId)
        }
        captured = true
      }
      dragRef.current = {
        pointerId: drag.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        totalDistance,
        captured,
      }
      event.preventDefault()
      setViewport((current) => ({
        ...current,
        offsetX: current.offsetX + graphDelta.x,
        offsetY: current.offsetY + graphDelta.y,
      }))
    },
    [layout],
  )

  const finishDrag = useCallback((event: ReactPointerEvent<SVGSVGElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (drag.totalDistance > DRAG_CLICK_THRESHOLD) {
      suppressNextNodeClickRef.current = true
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current)
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null
        suppressNextNodeClickRef.current = false
      }, 0)
    }
    if (drag.captured && typeof event.currentTarget.releasePointerCapture === 'function') {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
  }, [])

  const consumeSuppressedClick = useCallback((): boolean => {
    if (suppressNextNodeClickRef.current) {
      suppressNextNodeClickRef.current = false
      return true
    }
    return false
  }, [])

  const activateNode = useCallback(
    (node: PositionedNode): void => {
      const target = inspectorTargetForNode(node)
      if (!target) return
      setSelectedNodeId(node.id)
      openInspector(target)
    },
    [openInspector],
  )

  const handleNodeClick = useCallback(
    (event: ReactMouseEvent, node: PositionedNode): void => {
      event.stopPropagation()
      if (consumeSuppressedClick()) return
      activateNode(node)
    },
    [activateNode, consumeSuppressedClick],
  )

  const handleEdgeActivate = useCallback(
    (interactionId: string): void => {
      openInspector({ kind: 'interaction', id: interactionId })
    },
    [openInspector],
  )

  const handleEdgeClick = useCallback(
    (event: ReactMouseEvent, interactionId: string): void => {
      event.stopPropagation()
      if (consumeSuppressedClick()) return
      handleEdgeActivate(interactionId)
    },
    [consumeSuppressedClick, handleEdgeActivate],
  )

  const handleBackgroundClick = useCallback((): void => {
    if (consumeSuppressedClick()) return
    setSelectedNodeId(null)
  }, [consumeSuppressedClick])

  const handleFocusNode = useCallback(
    (node: PositionedNode): void => {
      if (!layout) return
      setViewport((current) => centerViewportOnNode(layout, node, Math.max(current.scale, 1.45)))
      activateNode(node)
    },
    [activateNode, layout],
  )

  const handleZoomIn = useCallback((): void => {
    if (!layout) return
    const center = { x: layout.width / 2, y: layout.height / 2 }
    setViewport((current) => zoomViewportAroundPoint(current, center, current.scale * 1.25))
  }, [layout])

  const handleZoomOut = useCallback((): void => {
    if (!layout) return
    const center = { x: layout.width / 2, y: layout.height / 2 }
    setViewport((current) => zoomViewportAroundPoint(current, center, current.scale / 1.25))
  }, [layout])

  const handleFit = useCallback((): void => {
    setViewport(DEFAULT_VIEWPORT)
  }, [])

  return (
    <div className={cn('mx-auto flex h-full min-h-0 w-full max-w-none flex-col gap-3', className)}>
      {showHeader ? <PageHead eyebrow="Graph" title="Graph" /> : null}
      {graph.isError && graph.data !== undefined ? (
        <QueryError
          title="Could not refresh the graph"
          error={graph.error}
          onRetry={() => void graph.refetch()}
        />
      ) : null}
      {graph.isLoading && graph.data === undefined ? (
        <Loading />
      ) : graph.isError && graph.data === undefined ? (
        <QueryError
          title="Could not load the graph"
          error={graph.error}
          onRetry={() => void graph.refetch()}
        />
      ) : !graph.data || graph.data.nodes.length === 0 ? (
        <EmptyState
          title="Nothing to graph yet"
          hint="People, projects, and the records that connect them will appear here."
          variant="plain"
        />
      ) : (
        <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-border/60 bg-background">
          {layout ? (
            <div
              aria-live="polite"
              className="pointer-events-none absolute left-3 top-3 z-10 flex items-center gap-2 rounded-full border border-border/70 bg-card/80 px-2.5 py-1 font-mono text-[11px] text-muted-foreground backdrop-blur-md"
            >
              <span className="tabular-nums">
                {layout.nodes.length} {layout.nodes.length === 1 ? 'node' : 'nodes'}
              </span>
              <span aria-hidden>·</span>
              <span className="tabular-nums">
                {layout.edges.length} {layout.edges.length === 1 ? 'link' : 'links'}
              </span>
            </div>
          ) : null}

          {layoutState.status === 'idle' ? (
            <div className="flex h-full min-h-[24rem] flex-col items-center justify-center gap-3 pb-16">
              <EmptyState
                title={
                  unlinkedCount > 0
                    ? 'Only unlinked nodes match these filters'
                    : 'All node types hidden'
                }
                hint={
                  unlinkedCount > 0
                    ? `${unlinkedCount} unlinked ${unlinkedCount === 1 ? 'node is' : 'nodes are'} hidden by default.`
                    : 'Turn on a node type in the dock below to draw the graph.'
                }
                variant="plain"
              />
              <div className="flex items-center gap-2">
                {unlinkedCount > 0 ? (
                  <Button variant="secondary" size="sm" onClick={() => setShowUnlinked(true)}>
                    Show {unlinkedCount} unlinked
                  </Button>
                ) : (
                  <Button variant="secondary" size="sm" onClick={resetFilters}>
                    Reset filters
                  </Button>
                )}
              </div>
            </div>
          ) : layoutState.status === 'pending' ? (
            <div className="flex h-full min-h-[24rem] items-center justify-center pb-16">
              <Loading />
            </div>
          ) : layout ? (
            <GraphCanvas
              svgRef={svgRef}
              layout={layout}
              viewport={viewport}
              selectedNodeId={selectedNodeId}
              hoveredNodeId={hoveredNodeId}
              spotlightNodes={spotlightNodes}
              onHoverNode={setHoveredNodeId}
              onNodeClick={handleNodeClick}
              onNodeActivate={activateNode}
              onEdgeClick={handleEdgeClick}
              onEdgeActivate={handleEdgeActivate}
              onBackgroundClick={handleBackgroundClick}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerEnd={finishDrag}
            />
          ) : null}

          <GraphControlDock
            presentKinds={presentKinds}
            visibleKinds={visibleKinds}
            onToggleKind={toggleKind}
            showUnlinked={showUnlinked}
            unlinkedCount={unlinkedCount}
            onToggleUnlinked={() => setShowUnlinked((current) => !current)}
            searchableNodes={layout?.nodes ?? []}
            onFocusNode={handleFocusNode}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onFit={handleFit}
            zoomScale={viewport.scale}
          />
        </div>
      )}
    </div>
  )
}
