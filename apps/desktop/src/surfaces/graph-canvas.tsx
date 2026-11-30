import type {
  KeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  RefObject,
} from 'react'
import type { GraphViewport } from './graph-geometry'
import type { GraphLayout, PositionedNode } from './graph-layout'
import {
  KIND_COLOR,
  clip,
  inspectorTargetForNode,
  interactionEdgeWidth,
  maxVisibleLabelsForScale,
  nodeAccentColor,
  selectLabelForNode,
} from './graph-nodes'

const MIN_NODE_HIT_RADIUS = 16
const DIMMED_OPACITY = 0.14

function handleActivationKey(event: KeyboardEvent<SVGGElement>, activate: () => void): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  activate()
}

export interface GraphCanvasProps {
  svgRef: RefObject<SVGSVGElement | null>
  layout: GraphLayout
  viewport: GraphViewport
  selectedNodeId: string | null
  hoveredNodeId: string | null
  spotlightNodes: ReadonlySet<string> | null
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
    Math.max(10, Math.min(13, 12 / Math.pow(viewport.scale, 0.35))) * viewBoxScale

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
      <g
        data-testid="graph-viewport"
        transform={`translate(${viewport.offsetX} ${viewport.offsetY}) scale(${viewport.scale})`}
      >
        {/* Structural edges */}
        <g stroke="hsl(var(--border))" strokeWidth={1}>
          {layout.edges
            .filter((edge) => edge.kind !== 'interaction')
            .map((edge, index) => {
              const incidentToHover =
                hoveredNodeId !== null &&
                (edge.source.id === hoveredNodeId || edge.target.id === hoveredNodeId)
              const dimmed = hoveredNodeId !== null && !incidentToHover
              return (
                <line
                  key={`${edge.source.id}-${edge.target.id}-${index}`}
                  x1={edge.source.x}
                  y1={edge.source.y}
                  x2={edge.target.x}
                  y2={edge.target.y}
                  stroke={incidentToHover ? 'hsl(var(--primary))' : 'hsl(var(--border))'}
                  strokeWidth={incidentToHover ? 1.6 : 1}
                  strokeOpacity={dimmed ? DIMMED_OPACITY : incidentToHover ? 0.85 : 0.52}
                  style={{ transition: 'stroke-opacity 150ms ease, stroke 150ms ease' }}
                />
              )
            })}
        </g>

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

        {/* Weighted interaction edges (opt-in) */}
        <g data-testid="graph-interaction-edge-layer">
          {layout.edges
            .filter((edge) => edge.kind === 'interaction')
            .map((edge, index) => {
              const interactionId = edge.interactionId
              const incidentToHover =
                hoveredNodeId !== null &&
                (edge.source.id === hoveredNodeId || edge.target.id === hoveredNodeId)
              const dimmed = hoveredNodeId !== null && !incidentToHover
              return (
                <g
                  key={`interaction-${edge.source.id}-${edge.target.id}-${index}`}
                  className={interactionId ? 'group cursor-pointer' : undefined}
                  onClick={
                    interactionId ? (event) => onEdgeClick(event, interactionId) : undefined
                  }
                  onKeyDown={
                    interactionId
                      ? (event) => handleActivationKey(event, () => onEdgeActivate(interactionId))
                      : undefined
                  }
                  role={interactionId ? 'button' : undefined}
                  tabIndex={interactionId ? 0 : undefined}
                  aria-label={
                    interactionId
                      ? `Open interaction between ${edge.source.label} and ${edge.target.label}`
                      : undefined
                  }
                >
                  <line
                    x1={edge.source.x}
                    y1={edge.source.y}
                    x2={edge.target.x}
                    y2={edge.target.y}
                    stroke="transparent"
                    strokeWidth={12}
                  />
                  <line
                    x1={edge.source.x}
                    y1={edge.source.y}
                    x2={edge.target.x}
                    y2={edge.target.y}
                    stroke={KIND_COLOR.interaction}
                    strokeWidth={interactionEdgeWidth(edge.weight)}
                    strokeOpacity={dimmed ? DIMMED_OPACITY : incidentToHover ? 0.92 : 0.55}
                    strokeLinecap="round"
                    style={{ transition: 'stroke-opacity 150ms ease' }}
                    className="group-focus-visible:stroke-primary group-focus-visible:[stroke-opacity:1]"
                  />
                </g>
              )
            })}
        </g>

        {/* Nodes + zoom-adaptive labels */}
        <g data-testid="graph-nodes-layer">
          {layout.nodes.map((node) => {
            const interactive = inspectorTargetForNode(node) !== null
            const isSelected = node.id === selectedNodeId
            const isHovered = node.id === hoveredNodeId
            const inSpotlight = spotlightNodes === null || spotlightNodes.has(node.id)
            const dimmed = !inSpotlight
            const accent = nodeAccentColor(node)
            const rank = node.importanceRank ?? 0
            const showLabel =
              node.kind === 'self' ||
              isSelected ||
              isHovered ||
              (spotlightNodes !== null && spotlightNodes.has(node.id)) ||
              rank < labelBudget

            return (
              <g
                key={node.id}
                transform={`translate(${node.x} ${node.y})`}
                opacity={dimmed ? DIMMED_OPACITY : 1}
                data-dimmed={dimmed ? 'true' : 'false'}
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

                <circle
                  r={node.radius}
                  fill={accent}
                  stroke="hsl(var(--background))"
                  strokeWidth={isSelected || node.kind === 'self' ? 2 : 1.25}
                />

                {showLabel ? (
                  <text
                    x={0}
                    y={node.radius + labelFontSize + 2}
                    textAnchor="middle"
                    className="pointer-events-none fill-foreground"
                    fontSize={labelFontSize}
                    fontWeight={
                      node.kind === 'self' || isSelected || isHovered || rank < 8 ? 600 : 500
                    }
                    paintOrder="stroke"
                    stroke="hsl(var(--background))"
                    strokeWidth={3}
                    strokeLinejoin="round"
                  >
                    {clip(node.label)}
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
