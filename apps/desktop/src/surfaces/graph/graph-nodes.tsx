import type { ReactNode } from 'react'
import type { Graph, GraphNodeKind } from '@local-brain/core'
import { X } from 'lucide-react'
import { Button } from '../../components/button'
import { StrengthMeter } from '../../components/detail/strength-meter'
import type { InspectorTarget } from '../../components/inspector-sheet'
import { getProjectColor } from '../../lib/project-colors'
import type { Route } from '../../routing/route'
import type { GraphLayout, PositionedNode } from './graph-layout'

export type GraphFilterKind = GraphNodeKind | 'interaction' | 'relationship'
export type VisibleGraphNodeKind = Exclude<GraphNodeKind, 'memory'>
export type VisibleGraphFilterKind = VisibleGraphNodeKind | 'interaction' | 'relationship'
export type MinStrengthFilter = 0 | 3 | 4

export const STRENGTH_FILTER_OPTIONS: ReadonlyArray<{
  value: MinStrengthFilter
  label: string
  ariaLabel: string
}> = [
  { value: 0, label: 'All', ariaLabel: 'All strengths' },
  { value: 3, label: '3+', ariaLabel: 'Strength 3 or higher' },
  { value: 4, label: '4+', ariaLabel: 'Strength 4 or higher' },
]

/** Curated Obsidian & Warm Paper palette per graph entity kind. */
export const KIND_COLOR: Record<GraphFilterKind, string> = {
  self: '#6366f1',
  person: '#3b82f6',
  organization: '#8b5cf6',
  project: '#10b981',
  task: '#06b6d4',
  document: '#64748b',
  interaction: '#ec4899',
  relationship: '#6366f1',
  memory: '#f59e0b',
}

export const KIND_LABEL: Record<VisibleGraphFilterKind, string> = {
  self: 'You',
  person: 'People',
  organization: 'Organizations',
  project: 'Projects',
  relationship: 'Connections',
  task: 'Tasks',
  document: 'Documents',
  interaction: 'Interactions',
}

/** Compact labels used in the floating control dock pills. */
export const DOCK_KIND_LABEL: Record<VisibleGraphFilterKind, string> = {
  self: 'You',
  person: 'People',
  organization: 'Orgs',
  project: 'Projects',
  relationship: 'Connections',
  task: '+ Tasks',
  document: '+ Docs',
  interaction: '+ Interactions',
}

/** A singular label for a single selected node (the filter labels are plural). */
const KIND_SINGULAR: Record<VisibleGraphNodeKind, string> = {
  self: 'You',
  person: 'Person',
  organization: 'Organization',
  project: 'Project',
  task: 'Task',
  document: 'Document',
}

export const ALL_KINDS = Object.keys(KIND_LABEL) as VisibleGraphFilterKind[]
export const HIDDEN_NODE_KINDS = new Set<GraphNodeKind>(['memory'])

/** Primary node and edge types enabled by default for a clean, legible constellation. */
export const DEFAULT_VISIBLE_KINDS: readonly VisibleGraphFilterKind[] = [
  'person',
  'organization',
  'project',
  'relationship',
]

/** Primary toggle kinds shown first in the floating dock. */
export const PRIMARY_DOCK_KINDS: readonly VisibleGraphFilterKind[] = [
  'person',
  'organization',
  'project',
  'relationship',
]

/** Secondary opt-in kinds shown after a subtle divider in the floating dock. */
export const OPT_IN_DOCK_KINDS: readonly VisibleGraphFilterKind[] = [
  'task',
  'document',
  'interaction',
]

/** Number of highest-importance node labels visible at default zoom (scale <= 1). */
export const DEFAULT_VISIBLE_LABELS = 28

/** Return the fill/accent color for a graph node (projects use their deterministic brand color). */
export function nodeAccentColor(node: Pick<PositionedNode, 'kind' | 'label'>): string {
  if (node.kind === 'project') {
    return getProjectColor(node.label).hex
  }
  return KIND_COLOR[node.kind]
}

/** Return the singular human label for a graph node kind. */
export function singularKindLabel(kind: GraphNodeKind): string {
  if (kind === 'memory') return 'Memory'
  return KIND_SINGULAR[kind]
}

/** How many ranked node labels to reveal at a given zoom scale. */
export function maxVisibleLabelsForScale(scale: number): number {
  if (scale <= 1.05) return DEFAULT_VISIBLE_LABELS
  if (scale >= 2.1) return Number.POSITIVE_INFINITY
  return Math.round(DEFAULT_VISIBLE_LABELS * Math.pow(scale, 2.4))
}

export interface FilteredGraphView {
  filtered: Graph
  /** Count of non-self nodes matching the active kinds that have 0 connecting edges. */
  unlinkedCount: number
}

export interface FilterGraphOptions {
  /** Minimum relationship strength (0 = all, 3 = 3+, 4 = 4+) applied to non-self person nodes. */
  minStrength?: MinStrengthFilter
  /** Node IDs that must remain visible regardless of kind/strength/unlinked filters (e.g. active intro path). */
  preservedNodeIds?: ReadonlySet<string> | null
}

/**
 * Filter the full knowledge graph according to active kinds, minimum person
 * relationship strength, active intro-path preservation, and orphan visibility.
 *
 * - Always excludes `memory` nodes.
 * - Includes `self` automatically whenever at least one non-self node kind is
 *   enabled (or if `self` is explicitly toggled on, or an intro path is active),
 *   so the constellation stays centered on the user.
 * - Filters non-self `person` nodes by `(node.relationshipStrength ?? 0) >= minStrength`
 *   when `minStrength > 0`, always preserving `self` and `preservedNodeIds`.
 * - Computes connectivity across non-memory edges (respecting `interaction` and
 *   `relationship` toggles) and hides 0-edge non-self orphan nodes unless
 *   `showUnlinked` is true or the node is in `preservedNodeIds`.
 */
export function filterGraphForView(
  graph: Graph,
  visibleKinds: ReadonlySet<VisibleGraphFilterKind>,
  showUnlinked: boolean,
  options: FilterGraphOptions = {},
): FilteredGraphView {
  const showInteractions = visibleKinds.has('interaction')
  const showRelationships = visibleKinds.has('relationship')
  const minStrength = options.minStrength ?? 0
  const preservedNodeIds = options.preservedNodeIds ?? null
  const hasPreservedNodes = preservedNodeIds !== null && preservedNodeIds.size > 0
  const hasAnyNodeKind =
    visibleKinds.has('person') ||
    visibleKinds.has('organization') ||
    visibleKinds.has('project') ||
    visibleKinds.has('task') ||
    visibleKinds.has('document') ||
    visibleKinds.has('self')

  const nonMemoryNodeIds = new Set(
    graph.nodes.filter((node) => !HIDDEN_NODE_KINDS.has(node.kind)).map((node) => node.id),
  )

  const connectedNodeIds = new Set<string>()
  for (const edge of graph.edges) {
    if (!showInteractions && edge.kind === 'interaction') continue
    if (!showRelationships && edge.kind === 'relationship') continue
    if (!nonMemoryNodeIds.has(edge.source) || !nonMemoryNodeIds.has(edge.target)) continue
    connectedNodeIds.add(edge.source)
    connectedNodeIds.add(edge.target)
  }

  const kindMatchedNodes =
    hasAnyNodeKind || hasPreservedNodes
      ? graph.nodes.filter((node) => {
          if (HIDDEN_NODE_KINDS.has(node.kind)) return false
          if (node.kind === 'self') return true
          if (preservedNodeIds?.has(node.id)) return true
          if (!visibleKinds.has(node.kind as VisibleGraphNodeKind)) return false
          if (node.kind === 'person' && minStrength > 0) {
            return (node.relationshipStrength ?? 0) >= minStrength
          }
          return true
        })
      : []

  let unlinkedCount = 0
  const nodes = kindMatchedNodes.filter((node) => {
    if (node.kind === 'self') return true
    if (preservedNodeIds?.has(node.id)) return true
    const connected = connectedNodeIds.has(node.id)
    if (!connected) {
      unlinkedCount += 1
      return showUnlinked
    }
    return true
  })

  const nodeIds = new Set(nodes.map((node) => node.id))
  const edges = graph.edges.filter(
    (edge) =>
      (showInteractions || edge.kind !== 'interaction') &&
      (showRelationships || edge.kind !== 'relationship') &&
      nodeIds.has(edge.source) &&
      nodeIds.has(edge.target),
  )

  return {
    filtered: {
      ...graph,
      nodes,
      edges,
    },
    unlinkedCount,
  }
}

export function routeForNode(node: PositionedNode): Route | null {
  switch (node.kind) {
    case 'self':
    case 'person':
      return { kind: 'person', id: node.id }
    case 'organization':
      return { kind: 'organization', id: node.id }
    case 'project':
      return { kind: 'project', id: node.id }
    case 'task':
      return { kind: 'task', id: node.id }
    case 'document':
      return { kind: 'document', id: node.id }
    case 'memory':
      return null
  }
}

/** Convert a graph node into an InspectorSheet target, or `null` for non-inspectable kinds. */
export function inspectorTargetForNode(
  node: Pick<PositionedNode, 'id' | 'kind'>,
): InspectorTarget | null {
  switch (node.kind) {
    case 'self':
    case 'person':
      return { kind: 'person', id: node.id }
    case 'organization':
      return { kind: 'organization', id: node.id }
    case 'project':
      return { kind: 'project', id: node.id }
    case 'task':
      return { kind: 'task', id: node.id }
    case 'document':
      return { kind: 'document', id: node.id }
    case 'memory':
      return null
  }
}

export function actionLabelForNode(node: PositionedNode): string {
  const kind = node.kind === 'self' ? 'person' : node.kind
  return `Open ${kind} ${node.label}`
}

export function selectLabelForNode(node: PositionedNode): string {
  const kind = node.kind === 'self' ? 'person' : node.kind
  return `Select ${kind} ${node.label}`
}

export function clip(label: string): string {
  return label.length > 22 ? `${label.slice(0, 21)}…` : label
}

/** Thicken an interaction edge by how many interactions connect the pair. */
export function interactionEdgeWidth(weight: number | undefined): number {
  return Math.min(5.5, 1.25 + Math.log2((weight ?? 1) + 1) * 1.05)
}

/** Thicken an explicit relationship edge proportionally to its 1–5 closeness strength. */
export function relationshipEdgeWidth(strength: number | undefined): number {
  const clamped = Math.max(1, Math.min(5, strength ?? 3))
  return 1.1 + clamped * 0.45
}

/** Distinct neighbours of a node among the edges currently drawn. */
export function countConnections(layout: GraphLayout, nodeId: string): number {
  const neighbours = new Set<string>()
  for (const edge of layout.edges) {
    if (edge.source.id === nodeId) neighbours.add(edge.target.id)
    else if (edge.target.id === nodeId) neighbours.add(edge.source.id)
  }
  return neighbours.size
}

/** Contextual panel for the selected node: what it is, how connected, and a way in. */
export function NodeDetailsPanel({
  node,
  connectionCount,
  onOpen,
  onClose,
}: {
  node: PositionedNode
  connectionCount: number
  onOpen: () => void
  onClose: () => void
}): ReactNode {
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-background/95 p-2.5 shadow-[0_8px_28px_rgba(2,6,23,0.12)]"
      role="group"
      aria-label="Selected node"
    >
      <div className="flex items-start justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          <span
            aria-hidden="true"
            className="inline-block size-2 shrink-0 rounded-full"
            style={{ backgroundColor: nodeAccentColor(node) }}
          />
          {KIND_SINGULAR[node.kind as VisibleGraphNodeKind]}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Clear selection"
          title="Clear selection"
          className="-mr-1 -mt-1 inline-flex size-10 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
      <p className="break-words text-sm font-medium leading-snug text-foreground">{node.label}</p>
      {node.kind === 'person' && node.relationshipStrength ? (
        <StrengthMeter strength={node.relationshipStrength} showLabel />
      ) : null}
      <p className="text-xs text-muted-foreground">
        {connectionCount} {connectionCount === 1 ? 'connection' : 'connections'}
      </p>
      <Button
        variant="primary"
        size="sm"
        className="h-10 w-full"
        onClick={onOpen}
        aria-label={actionLabelForNode(node)}
      >
        Open page
      </Button>
    </div>
  )
}
