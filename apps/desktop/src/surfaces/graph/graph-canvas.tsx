import {
  useMemo,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { formatRelationshipKindLabel } from '@local-brain/core'
import { GraphMarker } from './graph-marker'
import type { GraphViewport } from './graph-geometry'
import type { GraphLayout, PositionedNode } from './graph-layout'
import {
  KIND_COLOR,
  clip,
  inspectorTargetForNode,
  interactionEdgeWidth,
  maxVisibleLabelsForScale,
  nodeAccentColor,
  relationshipEdgeWidth,
  selectLabelForNode,
} from './graph-nodes'

const MIN_NODE_HIT_RADIUS = 16
const DIMMED_OPACITY = 0.14

export interface IntroPathHighlightEdge {
  sourceId: string
  targetId: string
  isPrimary: boolean
}

function handleActivationKey(event: KeyboardEvent<SVGGElement>, activate: () => void): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  activate()
}

function relationshipEdgeOpacity(strength: number | undefined): number {
  const clamped = Math.max(1, Math.min(5, strength ?? 3))
  return 0.36 + (clamped / 5) * 0.46
}

export interface GraphCanvasProps {
  svgRef: RefObject<SVGSVGElement | null>
  layout: GraphLayout
  viewport: GraphViewport
  selectedNodeId: string | null
  hoveredNodeId: string | null
  spotlightNodes: ReadonlySet<string> | null
  introPathNodeIds?: ReadonlySet<string> | null
  introPathEdges?: readonly IntroPathHighlightEdge[]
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
  introPathNodeIds = null,
  introPathEdges = [],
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

  const nodeById = useMemo(
    () => new Map(layout.nodes.map((node) => [node.id, node])),
    [layout.nodes],
  )
  const primaryIntroEdgeKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const edge of introPathEdges) {
      if (!edge.isPrimary) continue
      const [a, b] =
        edge.sourceId < edge.targetId
          ? [edge.sourceId, edge.targetId]
          : [edge.targetId, edge.sourceId]
      keys.add(`${a}\u0000${b}`)
    }
    return keys
  }, [introPathEdges])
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
  const orderedIntroEdges = useMemo(
    () => [...introPathEdges].sort((a, b) => Number(a.isPrimary) - Number(b.isPrimary)),
    [introPathEdges],
  )
  const introModeActive = introPathNodeIds !== null && introPathNodeIds.size > 0
  const dimBackgroundEdges = hoveredNodeId !== null || introModeActive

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
        {/* Structural edges */}
        <g stroke="hsl(var(--border))" strokeWidth={1}>
          {layout.edges
            .filter((edge) => edge.kind !== 'interaction' && edge.kind !== 'relationship')
            .map((edge, index) => {
              const incidentToHover =
                hoveredNodeId !== null &&
                (edge.source.id === hoveredNodeId || edge.target.id === hoveredNodeId)
              const dimmed = dimBackgroundEdges && !incidentToHover
              const { source, target } = edge
              const color = nodeAccentColor(source.kind === 'project' || target.kind === 'self' ? source : target)
              const cx = (source.x + target.x) / 2 + (target.y - source.y) * 0.08
              const cy = (source.y + target.y) / 2 - (target.x - source.x) * 0.08
              return (
                <path
                  key={`${source.id}-${target.id}-${index}`}
                  d={`M${source.x} ${source.y} Q${cx} ${cy} ${target.x} ${target.y}`}
                  fill="none"
                  stroke={incidentToHover ? 'hsl(var(--primary))' : color}
                  strokeWidth={incidentToHover ? 1.6 : 1}
                  strokeOpacity={dimmed ? DIMMED_OPACITY : incidentToHover ? 0.85 : 0.52}
                  style={{ transition: 'stroke-opacity 150ms ease, stroke 150ms ease' }}
                />
              )
            })}
        </g>

        {/* Explicit person-to-person relationship edges */}
        <g data-testid="graph-relationship-edge-layer">
          {layout.edges
            .filter((edge) => edge.kind === 'relationship')
            .map((edge, index) => {
              const incidentToHover =
                hoveredNodeId !== null &&
                (edge.source.id === hoveredNodeId || edge.target.id === hoveredNodeId)
              const [pairA, pairB] =
                edge.source.id < edge.target.id
                  ? [edge.source.id, edge.target.id]
                  : [edge.target.id, edge.source.id]
              const inPrimaryIntroPath =
                introModeActive &&
                hoveredNodeId === null &&
                primaryIntroEdgeKeys.has(`${pairA}\u0000${pairB}`)
              const dimmed = dimBackgroundEdges && !incidentToHover && !inPrimaryIntroPath
              const kindLabel = edge.relationshipKind
                ? formatRelationshipKindLabel(edge.relationshipKind)
                : 'Connection'
              const endedSuffix = edge.endedOn ? ` · ended ${edge.endedOn.slice(0, 10)}` : ''
              const tooltip = edge.strength
                ? `${kindLabel} · ${edge.strength}/5${endedSuffix}`
                : `${kindLabel}${endedSuffix}`

              // Shorten directed lines along the unit vector so the arrowhead tip
              // meets the target circle's outer edge instead of hiding beneath it.
              let x2 = edge.target.x
              let y2 = edge.target.y
              if (edge.direction === 'directed') {
                const dx = edge.target.x - edge.source.x
                const dy = edge.target.y - edge.source.y
                const dist = Math.hypot(dx, dy)
                const trim = edge.target.radius + 1.5
                if (dist > trim) {
                  x2 = edge.target.x - (dx / dist) * trim
                  y2 = edge.target.y - (dy / dist) * trim
                }
              }
              return (
                <line
                  key={`rel-${edge.relationshipId ?? `${edge.source.id}-${edge.target.id}`}-${index}`}
                  x1={edge.source.x}
                  y1={edge.source.y}
                  x2={x2}
                  y2={y2}
                  stroke={KIND_COLOR.relationship}
                  strokeWidth={relationshipEdgeWidth(edge.strength)}
                  strokeDasharray={edge.endedOn ? '4 3' : undefined}
                  strokeOpacity={
                    dimmed
                      ? DIMMED_OPACITY
                      : incidentToHover || inPrimaryIntroPath
                        ? 0.95
                        : relationshipEdgeOpacity(edge.strength) * (edge.endedOn ? 0.7 : 1)
                  }
                  strokeLinecap="round"
                  markerEnd={edge.direction === 'directed' ? 'url(#graph-rel-arrow)' : undefined}
                  data-edge-kind="relationship"
                  data-relationship-strength={edge.strength ?? undefined}
                  style={{ transition: 'stroke-opacity 150ms ease' }}
                >
                  <title>{tooltip}</title>
                </line>
              )
            })}
        </g>

        {/* Active warm-intro path highlight overlay (alternates dashed underneath, primary solid on top) */}
        {orderedIntroEdges.length > 0 ? (
          <g data-testid="graph-intro-path-layer" pointerEvents="none">
            {orderedIntroEdges.map((edge) => {
              const source = nodeById.get(edge.sourceId)
              const target = nodeById.get(edge.targetId)
              if (!source || !target) return null
              return (
                <g key={`intro-${edge.sourceId}-${edge.targetId}`} data-intro-edge="true">
                  {edge.isPrimary ? (
                    <line
                      x1={source.x}
                      y1={source.y}
                      x2={target.x}
                      y2={target.y}
                      stroke="hsl(var(--primary))"
                      strokeWidth={8}
                      strokeOpacity={0.22}
                      strokeLinecap="round"
                    />
                  ) : null}
                  <line
                    x1={source.x}
                    y1={source.y}
                    x2={target.x}
                    y2={target.y}
                    stroke="hsl(var(--primary))"
                    strokeWidth={edge.isPrimary ? 2.75 : 1.5}
                    strokeOpacity={edge.isPrimary ? 1 : 0.45}
                    strokeDasharray={edge.isPrimary ? undefined : '4 4'}
                    strokeLinecap="round"
                  />
                </g>
              )
            })}
          </g>
        ) : null}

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
              const dimmed = dimBackgroundEdges && !incidentToHover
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
