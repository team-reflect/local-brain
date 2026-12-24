import {
  useMemo,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { InteractionEdges, IntroPathEdges, RelationshipEdges, StructuralEdges } from './graph-edges'
import { GraphMarker } from './graph-marker'
import type { GraphViewport } from './graph-geometry'
import type { GraphLayout, PositionedNode } from './graph-layout'
import {
  DIMMED_OPACITY,
  KIND_COLOR,
  clip,
  handleActivationKey,
  inspectorTargetForNode,
  maxVisibleLabelsForScale,
  nodeAccentColor,
  selectLabelForNode,
} from './graph-nodes'
import type { IntroPathHighlightEdge } from './use-graph-intro'

const MIN_NODE_HIT_RADIUS = 16

export interface GraphCanvasProps {
  svgRef: RefObject<SVGSVGElement | null>
  layout: GraphLayout
  viewport: GraphViewport
  selectedNodeId: string | null
  hoveredNodeId: string | null
  spotlightNodes: ReadonlySet<string> | null
  introPathNodeIds: ReadonlySet<string> | null
  introPathEdges: readonly IntroPathHighlightEdge[]
  onHoverNode: (nodeId: string | null) => void
  onNodeClick: (event: ReactMouseEvent, node: PositionedNode) => void
  onNodeActivate: (node: PositionedNode) => void
  onEdgeClick: (event: ReactMouseEvent, interactionId: string) => void
  onEdgeActivate: (interactionId: string) => void
  onBackgroundClick: () => void
  onPointerDown: (event: ReactPointerEvent<SVGSVGElement>) => void
  onPointerMove: (event: ReactPointerEvent<SVGSVGElement>) => void
  onPointerEnd: (event: ReactPointerEvent<SVGSVGElement>) => void
}

/** Full-bleed interactive SVG canvas for Living Graph 2.0. */
export function GraphCanvas({
  svgRef,
  layout,
  viewport,
  selectedNodeId,
  hoveredNodeId,
  spotlightNodes,
  introPathNodeIds,
  introPathEdges,
  onHoverNode,
  onNodeClick,
  onNodeActivate,
  onEdgeClick,
  onEdgeActivate,
  onBackgroundClick,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
}: GraphCanvasProps): ReactNode {
  const labelBudget = maxVisibleLabelsForScale(viewport.scale)
  // Scale SVG text proportionally to large graph viewBoxes so top constellation
  // labels remain legible (~11px on screen) at default 100% zoom.
  const viewBoxScale = Math.max(1, Math.min(2.1, layout.width / 1000))
  const labelFontSize =
    Math.max(10, Math.min(15, 14 / Math.pow(viewport.scale, 0.35))) * viewBoxScale

  const primaryIntroNodeIds = useMemo(() => {
    const ids = new Set<string>()
    for (const edge of introPathEdges) {
      if (edge.isPrimary) {
        ids.add(edge.sourceId)
        ids.add(edge.targetId)
      }
    }
    return ids
  }, [introPathEdges])
  const introModeActive = introPathNodeIds !== null && introPathNodeIds.size > 0
  const edgeLayer = {
    edges: layout.edges,
    hoveredNodeId,
    dimBackground: hoveredNodeId !== null || introModeActive,
  }

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      preserveAspectRatio="xMidYMid meet"
      className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing"
      role="group"
      aria-label="User-centered knowledge graph"
      onClick={onBackgroundClick}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
    >
      <defs>
        <linearGradient id="graph-monogram" x1="0" y1="0" x2="0.25" y2="1">
          <stop stopColor="white" stopOpacity={0.14} />
          <stop offset="1" stopColor="#071329" stopOpacity={0.3} />
        </linearGradient>
        <marker
          id="graph-rel-arrow"
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="5"
          markerHeight="5"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 7 4 L 0 7 z" fill={KIND_COLOR.relationship} fillOpacity={0.85} />
        </marker>
      </defs>

      <g
        data-testid="graph-viewport"
        transform={`translate(${viewport.offsetX} ${viewport.offsetY}) scale(${viewport.scale})`}
      >
        <StructuralEdges {...edgeLayer} />
        <RelationshipEdges {...edgeLayer} introPathEdges={introPathEdges} />
        <IntroPathEdges introPathEdges={introPathEdges} nodes={layout.nodes} />

        {/* Enlarged transparent node hit targets (below interaction links) */}
        <g data-testid="graph-node-hit-layer">
          {layout.nodes.map((node) => {
            if (!inspectorTargetForNode(node)) return null
            return (
              <circle
                key={`hit-${node.id}`}
                cx={node.x}
                cy={node.y}
                r={Math.max(node.radius, MIN_NODE_HIT_RADIUS)}
                fill="transparent"
                pointerEvents="all"
                className="cursor-pointer"
                onClick={(event) => onNodeClick(event, node)}
                onPointerEnter={() => onHoverNode(node.id)}
                onPointerLeave={() => onHoverNode(null)}
              />
            )
          })}
        </g>

        <InteractionEdges
          {...edgeLayer}
          onEdgeClick={onEdgeClick}
          onEdgeActivate={onEdgeActivate}
        />

        {/* Nodes + zoom-adaptive labels */}
        <g data-testid="graph-nodes-layer">
          {layout.nodes.map((node) => {
            const interactive = inspectorTargetForNode(node) !== null
            const isSelected = node.id === selectedNodeId
            const isHovered = node.id === hoveredNodeId
            const inIntroPath = introPathNodeIds !== null && introPathNodeIds.has(node.id)
            const inPrimaryIntroPath =
              inIntroPath && (primaryIntroNodeIds.size === 0 || primaryIntroNodeIds.has(node.id))
            const isAlternateIntroNode = inIntroPath && !inPrimaryIntroPath && hoveredNodeId === null
            const inSpotlight = spotlightNodes === null || spotlightNodes.has(node.id)
            const dimmed = !inSpotlight
            const accent = nodeAccentColor(node)
            const rank = node.importanceRank ?? 0
            const showLabel =
              node.kind === 'self' ||
              isSelected ||
              isHovered ||
              inIntroPath ||
              (spotlightNodes !== null && spotlightNodes.has(node.id)) ||
              rank < labelBudget

            return (
              <g
                key={node.id}
                transform={`translate(${node.x} ${node.y})`}
                opacity={dimmed ? DIMMED_OPACITY : isAlternateIntroNode ? 0.72 : 1}
                data-dimmed={dimmed ? 'true' : 'false'}
                data-intro-path={inIntroPath ? 'true' : 'false'}
                data-node-id={node.id}
                style={{ transition: 'opacity 150ms ease' }}
                className={interactive ? 'cursor-pointer' : undefined}
                onClick={interactive ? (event) => onNodeClick(event, node) : undefined}
                onKeyDown={
                  interactive
                    ? (event) => handleActivationKey(event, () => onNodeActivate(node))
                    : undefined
                }
                onPointerEnter={() => onHoverNode(node.id)}
                onPointerLeave={() => onHoverNode(null)}
                role={interactive ? 'button' : undefined}
                aria-pressed={interactive ? isSelected : undefined}
                tabIndex={interactive ? 0 : undefined}
                aria-label={interactive ? selectLabelForNode(node) : undefined}
              >
                {node.kind === 'self' ? (
                  <circle
                    r={node.radius + 7}
                    fill={accent}
                    fillOpacity={0.12}
                    pointerEvents="none"
                  />
                ) : null}

                {inPrimaryIntroPath && node.kind !== 'self' ? (
                  <circle
                    r={node.radius + 5.5}
                    fill="hsl(var(--primary))"
                    fillOpacity={0.16}
                    stroke="hsl(var(--primary))"
                    strokeOpacity={0.9}
                    strokeWidth={2}
                    pointerEvents="none"
                  />
                ) : null}

                {node.kind === 'project' ? (
                  <circle
                    r={node.radius + 3}
                    fill="none"
                    stroke={accent}
                    strokeOpacity={0.45}
                    strokeWidth={1.75}
                    pointerEvents="none"
                  />
                ) : null}

                {isSelected || isHovered ? (
                  <circle
                    r={node.radius + 5}
                    fill="none"
                    stroke={accent}
                    strokeOpacity={isSelected ? 0.95 : 0.65}
                    strokeWidth={isSelected ? 2.25 : 1.5}
                    pointerEvents="none"
                  />
                ) : null}

                <GraphMarker node={node} accent={accent} detailed={showLabel} />

                {showLabel ? (
                  <text
                    data-node-label=""
                    x={0}
                    y={node.radius + labelFontSize + 2}
                    textAnchor="middle"
                    className="pointer-events-none fill-foreground"
                    fontSize={labelFontSize}
                    fontWeight={
                      node.kind === 'self' || isSelected || isHovered || inIntroPath || rank < 8
                        ? 600
                        : 500
                    }
                    paintOrder="stroke"
                    stroke="hsl(var(--background))"
                    strokeWidth={3}
                    strokeLinejoin="round"
                  >
                    {node.kind === 'self' ? 'You' : clip(node.label)}
                  </text>
                ) : null}
              </g>
            )
          })}
        </g>
      </g>
    </svg>
  )
}
