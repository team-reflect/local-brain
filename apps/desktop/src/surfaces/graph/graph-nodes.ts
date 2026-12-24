import type { KeyboardEvent } from 'react'
import type { Graph, GraphNodeKind } from '@local-brain/core'
import type { InspectorTarget } from '../../components/inspector-sheet'
import { getProjectColor } from '../../lib/project-colors'
import { clampRelationshipStrength, type PositionedNode } from './graph-layout'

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

/** Default accents for graph records and edges. */
export const KIND_COLOR: Record<GraphFilterKind, string> = {
  self: 'var(--lb-accent-solid)',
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

export const DEFAULT_VISIBLE_LABELS = 28

/** Opacity of nodes and edges outside the hover or intro-path spotlight. */
export const DIMMED_OPACITY = 0.14

/** Return the fill/accent color for a graph node (directory records use the same palette as their profiles). */
export function nodeAccentColor(node: Pick<PositionedNode, 'kind' | 'label'>): string {
  if (node.kind === 'project' || node.kind === 'person' || node.kind === 'organization') {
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

export function selectLabelForNode(node: PositionedNode): string {
  const kind = node.kind === 'self' ? 'person' : node.kind
  return `Select ${kind} ${node.label}`
}

export function clip(label: string): string {
  // Count code points so the cut never splits an emoji.
  const characters = Array.from(label)
  return characters.length > 22 ? `${characters.slice(0, 21).join('')}…` : label
}

/** Thicken an interaction edge by how many interactions connect the pair. */
export function interactionEdgeWidth(weight: number | undefined): number {
  return Math.min(5.5, 1.25 + Math.log2((weight ?? 1) + 1) * 1.05)
}

/** Thicken an explicit relationship edge proportionally to its 1–5 closeness strength. */
export function relationshipEdgeWidth(strength: number | undefined): number {
  return 1.1 + clampRelationshipStrength(strength) * 0.45
}

/** Fade an explicit relationship edge in proportion to its 1–5 closeness strength. */
export function relationshipEdgeOpacity(strength: number | undefined): number {
  return 0.36 + (clampRelationshipStrength(strength) / 5) * 0.46
}

/** Direction-independent key for the edge between two nodes. */
export function undirectedEdgeKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`
}

/** Run `activate` when Enter or Space is pressed on a focusable SVG node or edge. */
export function handleActivationKey(
  event: KeyboardEvent<SVGGElement>,
  activate: () => void,
): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  activate()
}
