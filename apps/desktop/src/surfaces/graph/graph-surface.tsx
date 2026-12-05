import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import type { IntroPath, IntroTarget } from '@local-brain/core'
import { Button } from '../../components/button'
import { StrengthMeter } from '../../components/detail/strength-meter'
import { EmptyState } from '../../components/empty-state'
import { useInspector } from '../../components/inspector-sheet'
import { Loading } from '../../components/loading'
import { PageHead } from '../../components/page-head'
import { QueryError } from '../../components/query-error'
import { blockingModalOpen } from '../../lib/commands/modal-guard'
import { useGraph, useIntroPaths } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { GraphCanvas, type IntroPathHighlightEdge } from './graph-canvas'
import { GraphControlDock } from './graph-dock'
import { GraphIntroCard } from './graph-intro-card'
import type { PositionedNode } from './graph-layout'
import {
  ALL_KINDS,
  DEFAULT_VISIBLE_KINDS,
  HIDDEN_NODE_KINDS,
  KIND_LABEL,
  countConnections,
  filterGraphForView,
  inspectorTargetForNode,
  nodeAccentColor,
  singularKindLabel,
  type MinStrengthFilter,
  type VisibleGraphFilterKind,
  type VisibleGraphNodeKind,
} from './graph-nodes'
import { useAsyncGraphLayout } from './use-async-graph-layout'
import { useGraphViewport } from './use-graph-viewport'

const GRAPH_INTRO_OPTIONS = { maxHops: 2, limit: 5 } as const
const EMPTY_INTRO_PATHS: readonly IntroPath[] = []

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
  const [minStrength, setMinStrength] = useState<MinStrengthFilter>(0)
  const [showUnlinked, setShowUnlinked] = useState(false)
  const [introTarget, setIntroTarget] = useState<IntroTarget | null>(null)
  const [selectedPathIndex, setSelectedPathIndex] = useState(0)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const hadInspectorTargetRef = useRef(false)

  const activeIntroTarget = useMemo<IntroTarget | null>(() => {
    if (!introTarget || !graph.data) return introTarget
    const exists = graph.data.nodes.some(
      (node) => node.id === introTarget.id && node.kind === introTarget.kind,
    )
    return exists ? introTarget : null
  }, [graph.data, introTarget])

  const introPathsQuery = useIntroPaths(activeIntroTarget, GRAPH_INTRO_OPTIONS)

  const presentKinds = useMemo(() => {
    if (!graph.data) return [] as VisibleGraphFilterKind[]
    const seen = new Set<VisibleGraphFilterKind>()
    for (const node of graph.data.nodes) {
      if (!HIDDEN_NODE_KINDS.has(node.kind) && node.kind in KIND_LABEL) {
        seen.add(node.kind as VisibleGraphNodeKind)
      }
    }
    if (graph.data.edges.some((edge) => edge.kind === 'relationship')) seen.add('relationship')
    if (graph.data.edges.some((edge) => edge.kind === 'interaction')) seen.add('interaction')
    return ALL_KINDS.filter((kind) => seen.has(kind))
  }, [graph.data])

  const introCandidates = useMemo(() => {
    if (!graph.data) return []
    return graph.data.nodes.filter(
      (node) => node.kind === 'person' || node.kind === 'organization',
    )
  }, [graph.data])

  const introTargetLabel = useMemo(() => {
    if (!activeIntroTarget || !graph.data) return ''
    return (
      graph.data.nodes.find((node) => node.id === activeIntroTarget.id)?.label ??
      activeIntroTarget.id
    )
  }, [activeIntroTarget, graph.data])

  const activeIntroPaths = introPathsQuery.data?.paths ?? EMPTY_INTRO_PATHS
  const clampedPathIndex =
    activeIntroPaths.length === 0 ? 0 : Math.min(selectedPathIndex, activeIntroPaths.length - 1)

  const introPathNodeIds = useMemo<ReadonlySet<string> | null>(() => {
    if (!activeIntroTarget) return null
    const ids = new Set<string>([activeIntroTarget.id])
    if (graph.data?.selfId) ids.add(graph.data.selfId)
    for (const path of activeIntroPaths) {
      for (const nodeId of path.nodeIds) ids.add(nodeId)
    }
    return ids
  }, [activeIntroPaths, activeIntroTarget, graph.data?.selfId])

  const introPathEdges = useMemo<IntroPathHighlightEdge[]>(() => {
    if (!activeIntroTarget || activeIntroPaths.length === 0) return []
    const byPair = new Map<string, IntroPathHighlightEdge>()
    const recordEdge = (a: string, b: string, isPrimary: boolean): void => {
      const [sourceId, targetId] = a < b ? [a, b] : [b, a]
      const key = `${sourceId}\u0000${targetId}`
      const existing = byPair.get(key)
      if (!existing || (isPrimary && !existing.isPrimary)) {
        byPair.set(key, { sourceId, targetId, isPrimary })
      }
    }

    activeIntroPaths.forEach((path, index) => {
      const isPrimary = index === clampedPathIndex
      for (const hop of path.hops) {
        recordEdge(hop.fromPersonId, hop.toPersonId, isPrimary)
      }
      if (activeIntroTarget.kind === 'organization') {
        recordEdge(path.targetPerson.id, activeIntroTarget.id, isPrimary)
      }
    })

    return [...byPair.values()]
  }, [activeIntroPaths, activeIntroTarget, clampedPathIndex])

  const filteredView = useMemo(() => {
    if (!graph.data) return null
    return filterGraphForView(graph.data, visibleKinds, showUnlinked, {
      minStrength,
      preservedNodeIds: introPathNodeIds,
    })
  }, [graph.data, introPathNodeIds, minStrength, showUnlinked, visibleKinds])

  const filteredGraph = filteredView?.filtered ?? null
  const unlinkedCount = filteredView?.unlinkedCount ?? 0

  const layoutState = useAsyncGraphLayout(filteredGraph)
  const layout = layoutState.layout
  const {
    svgRef,
    viewport,
    handlePointerDown,
    handlePointerMove,
    finishDrag,
    consumeSuppressedClick,
    focusNode,
    zoomIn,
    zoomOut,
    fit,
  } = useGraphViewport(layout)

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
    if (hoveredNodeId) {
      const set = new Set<string>([hoveredNodeId])
      const neighbors = adjacency.get(hoveredNodeId)
      if (neighbors) {
        for (const neighborId of neighbors) set.add(neighborId)
      }
      return set
    }
    if (introPathNodeIds && introPathNodeIds.size > 0) {
      return introPathNodeIds
    }
    return null
  }, [adjacency, hoveredNodeId, introPathNodeIds])

  const activeMetaNode = useMemo<PositionedNode | null>(() => {
    if (!layout) return null
    const activeId = hoveredNodeId ?? selectedNodeId
    if (!activeId) return null
    return layout.nodes.find((node) => node.id === activeId) ?? null
  }, [hoveredNodeId, layout, selectedNodeId])

  const activeMetaConnections = useMemo(() => {
    if (!layout || !activeMetaNode) return 0
    return countConnections(layout, activeMetaNode.id)
  }, [activeMetaNode, layout])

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
    if (!selectedNodeId && !introTarget) return undefined
    const handleKey = (event: globalThis.KeyboardEvent): void => {
      if (blockingModalOpen()) return
      if (event.key !== 'Escape') return
      if (selectedNodeId) setSelectedNodeId(null)
      else if (introTarget) setIntroTarget(null)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [introTarget, selectedNodeId])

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
    setMinStrength(0)
    setShowUnlinked(false)
    setIntroTarget(null)
    setSelectedPathIndex(0)
  }, [])

  const handleSelectIntroTarget = useCallback((target: IntroTarget): void => {
    setIntroTarget(target)
    setSelectedPathIndex(0)
  }, [])

  const handleClearIntroTarget = useCallback((): void => {
    setIntroTarget(null)
    setSelectedPathIndex(0)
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
      focusNode(node)
      activateNode(node)
    },
    [activateNode, focusNode],
  )

  const handleOpenIntroPerson = useCallback(
    (personId: string): void => {
      setSelectedNodeId(personId)
      openInspector({ kind: 'person', id: personId })
    },
    [openInspector],
  )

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
        <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-border/65 bg-card/35 backdrop-blur-xs">
          {layout ? (
            <div className="pointer-events-none absolute left-3 top-3 z-10 flex flex-col items-start gap-1.5">
              <div
                aria-live="polite"
                className="lb-glass-popover flex select-none items-center gap-2 rounded-full px-2.5 py-1 font-mono text-[11px] text-muted-foreground"
              >
                <span className="tabular-nums">
                  {layout.nodes.length} {layout.nodes.length === 1 ? 'node' : 'nodes'}
                </span>
                <span aria-hidden>·</span>
                <span className="tabular-nums">
                  {layout.edges.length} {layout.edges.length === 1 ? 'link' : 'links'}
                </span>
              </div>

              {activeMetaNode ? (
                <div
                  data-testid="graph-node-meta"
                  className="lb-glass-popover flex max-w-72 select-none flex-wrap items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden
                      className="inline-block size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: nodeAccentColor(activeMetaNode) }}
                    />
                    <span className="truncate font-medium text-foreground">
                      {activeMetaNode.label}
                    </span>
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {singularKindLabel(activeMetaNode.kind)}
                  </span>
                  {activeMetaNode.kind === 'person' && activeMetaNode.relationshipStrength ? (
                    <StrengthMeter strength={activeMetaNode.relationshipStrength} showLabel />
                  ) : null}
                  <span className="tabular-nums font-mono text-[10px] text-muted-foreground">
                    {activeMetaConnections}{' '}
                    {activeMetaConnections === 1 ? 'connection' : 'connections'}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {activeIntroTarget ? (
            <GraphIntroCard
              target={activeIntroTarget}
              targetLabel={introTargetLabel}
              selfId={graph.data?.selfId ?? null}
              result={introPathsQuery.data}
              isLoading={introPathsQuery.isLoading}
              isError={introPathsQuery.isError}
              selectedPathIndex={clampedPathIndex}
              onSelectPath={setSelectedPathIndex}
              onOpenPerson={handleOpenIntroPerson}
              onClear={handleClearIntroTarget}
            />
          ) : null}

          {layoutState.status === 'idle' ? (
            <div className="flex h-full min-h-[24rem] flex-col items-center justify-center gap-3 pb-16">
              <EmptyState
                title={
                  unlinkedCount > 0
                    ? 'Only unlinked nodes match these filters'
                    : minStrength > 0
                      ? `No contacts match strength ${minStrength}+`
                      : 'All node types hidden'
                }
                hint={
                  unlinkedCount > 0
                    ? `${unlinkedCount} unlinked ${unlinkedCount === 1 ? 'node is' : 'nodes are'} hidden by default.`
                    : minStrength > 0
                      ? 'Lower the strength filter or reset filters to see more of your network.'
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
              introPathNodeIds={introPathNodeIds}
              introPathEdges={introPathEdges}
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
            minStrength={minStrength}
            onChangeMinStrength={setMinStrength}
            showUnlinked={showUnlinked}
            unlinkedCount={unlinkedCount}
            onToggleUnlinked={() => setShowUnlinked((current) => !current)}
            searchableNodes={layout?.nodes ?? []}
            onFocusNode={handleFocusNode}
            introCandidates={introCandidates}
            introTarget={activeIntroTarget}
            onSelectIntroTarget={handleSelectIntroTarget}
            onClearIntroTarget={handleClearIntroTarget}
            onZoomIn={zoomIn}
            onZoomOut={zoomOut}
            onFit={fit}
            zoomScale={viewport.scale}
          />
        </div>
      )}
    </div>
  )
}
