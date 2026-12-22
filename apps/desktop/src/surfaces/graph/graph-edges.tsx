import { useMemo, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { formatRelationshipKindLabel } from '@local-brain/core'
import type { PositionedEdge, PositionedNode } from './graph-layout'
import {
  DIMMED_OPACITY,
  KIND_COLOR,
  handleActivationKey,
  interactionEdgeWidth,
  nodeAccentColor,
  relationshipEdgeOpacity,
  relationshipEdgeWidth,
  undirectedEdgeKey,
} from './graph-nodes'
import type { IntroPathHighlightEdge } from './use-graph-intro'

/**
 * The canvas's edge layers. Each renders one SVG group; GraphCanvas owns their
 * stacking order relative to the node hit targets and nodes.
 */
interface EdgeLayerProps {
  edges: readonly PositionedEdge[]
  hoveredNodeId: string | null
  /** Fade edges that are not incident to the hovered node. */
  dimBackground: boolean
}

function isIncident(edge: PositionedEdge, nodeId: string | null): boolean {
  return nodeId !== null && (edge.source.id === nodeId || edge.target.id === nodeId)
}

/** Curved scaffolding between records that have no richer edge of their own. */
export function StructuralEdges({ edges, hoveredNodeId, dimBackground }: EdgeLayerProps): ReactNode {
  return (
    <g stroke="hsl(var(--border))" strokeWidth={1}>
      {edges
        .filter((edge) => edge.kind !== 'interaction' && edge.kind !== 'relationship')
        .map((edge, index) => {
          const incidentToHover = isIncident(edge, hoveredNodeId)
          const dimmed = dimBackground && !incidentToHover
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
  )
}

/** Explicit person-to-person relationships, weighted by closeness and arrowed when directed. */
export function RelationshipEdges({
  edges,
  hoveredNodeId,
  dimBackground,
  introPathEdges,
}: EdgeLayerProps & { introPathEdges: readonly IntroPathHighlightEdge[] }): ReactNode {
  const primaryIntroEdgeKeys = useMemo(
    () =>
      new Set(
        introPathEdges
          .filter((edge) => edge.isPrimary)
          .map((edge) => undirectedEdgeKey(edge.sourceId, edge.targetId)),
      ),
    [introPathEdges],
  )

  return (
    <g data-testid="graph-relationship-edge-layer">
      {edges
        .filter((edge) => edge.kind === 'relationship')
        .map((edge, index) => {
          const incidentToHover = isIncident(edge, hoveredNodeId)
          const inPrimaryIntroPath =
            hoveredNodeId === null &&
            primaryIntroEdgeKeys.has(undirectedEdgeKey(edge.source.id, edge.target.id))
          const dimmed = dimBackground && !incidentToHover && !inPrimaryIntroPath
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
  )
}

/** Warm-intro highlight: dashed alternates underneath, the solid primary path on top. */
export function IntroPathEdges({
  introPathEdges,
  nodes,
}: {
  introPathEdges: readonly IntroPathHighlightEdge[]
  nodes: readonly PositionedNode[]
}): ReactNode {
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])
  const orderedIntroEdges = useMemo(
    () => [...introPathEdges].sort((a, b) => Number(a.isPrimary) - Number(b.isPrimary)),
    [introPathEdges],
  )
  if (orderedIntroEdges.length === 0) return null

  return (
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
  )
}

/** Weighted interaction links (opt-in), each opening the interaction it represents. */
export function InteractionEdges({
  edges,
  hoveredNodeId,
  dimBackground,
  onEdgeClick,
  onEdgeActivate,
}: EdgeLayerProps & {
  onEdgeClick: (event: ReactMouseEvent, interactionId: string) => void
  onEdgeActivate: (interactionId: string) => void
}): ReactNode {
  return (
    <g data-testid="graph-interaction-edge-layer">
      {edges
        .filter((edge) => edge.kind === 'interaction')
        .map((edge, index) => {
          const interactionId = edge.interactionId
          const incidentToHover = isIncident(edge, hoveredNodeId)
          const dimmed = dimBackground && !incidentToHover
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
  )
}
