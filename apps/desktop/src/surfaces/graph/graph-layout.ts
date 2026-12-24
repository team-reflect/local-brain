import type { Graph, GraphNodeKind, RelationshipDirection } from '@local-brain/core'
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceRadial,
  forceSimulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force'
import { normalizeStrengthLevel } from '../../lib/record-format'

/**
 * A force-directed layout for the user-centered graph, run to convergence and
 * returned statically (no animation). The self row is pinned at the center; the
 * rest settle under a weighted spring/charge simulation so that people who share
 * interactions cluster together — interaction edges pull harder and shorter the
 * more often you interact, while structural edges (knows/owns/member/...) act as
 * weak scaffolding. A faint radial force keeps a loose, legible "kind band" feel
 * (people inner, organizations/projects mid, tasks/documents outer) instead of a
 * free-floating hairball.
 *
 * Node radii and importance ranks are computed from weighted degree so hubs stand
 * out visually and label culling can surface only the top ~28 nodes at default zoom.
 *
 * The simulation is deterministic: positions are seeded from a fixed radial
 * placement, d3-force uses its own seeded PRNG, and we tick a fixed number of
 * times — so the same graph always produces the same layout. Pure and
 * synchronous, so it can be unit-tested without a DOM.
 */

export interface PositionedNode {
  id: string
  kind: GraphNodeKind
  label: string
  x: number
  y: number
  radius: number
  /** For person nodes: 1–5 relationship strength score, or null if unscored. */
  relationshipStrength?: number | null
  /** Number of distinct connections in this layout. */
  degree?: number
  /** 0-indexed importance rank (0 = highest priority for label display). */
  importanceRank?: number
}

export interface PositionedEdge {
  source: PositionedNode
  target: PositionedNode
  kind: string
  /** For interaction edges: how many interactions connect this pair. */
  weight?: number
  /** For interaction edges: the interaction to open when the edge is clicked. */
  interactionId?: string
  /** For relationship edges: durable `person_relationships.id`. */
  relationshipId?: string
  /** For relationship edges: normalized kind (e.g. `close_friend`). */
  relationshipKind?: string
  /** For relationship edges: `undirected` or `directed`. */
  direction?: RelationshipDirection
  /** For relationship edges: effective 1–5 closeness strength. */
  strength?: number
  /** For relationship edges: optional notes. */
  notes?: string | null
  /** For relationship edges: optional end date when the relationship ended. */
  endedOn?: string | null
}

export interface GraphLayout {
  width: number
  height: number
  nodes: PositionedNode[]
  edges: PositionedEdge[]
}

export interface LayoutOptions {
  width?: number
  height?: number
}

/** Which concentric band a node kind loosely belongs to. */
const BAND_FOR_KIND: Record<GraphNodeKind, number> = {
  self: 0,
  person: 1,
  organization: 2,
  project: 2,
  task: 3,
  document: 4,
  memory: 4,
}

/** Target ring radius per band - drives both the seed and the radial force. */
const BAND_RADIUS = [0, 150, 240, 340, 430]
/** A per-band angular offset so seeded bands don't line up before relaxing. */
const BAND_PHASE = [0, 0, 0.5, 0.9, 1.3]

const DEFAULT_WIDTH = 880
const DEFAULT_HEIGHT = 760
const OUTER_MARGIN = 64

// Hand-tuned force parameters. Adjust here to retune the layout's feel.
const CHARGE = -260 // node repulsion (Barnes-Hut)
const COLLIDE_PADDING = 22 // breathing room around each node's radius
const LINK_DIST_STRUCTURE = 120 // resting length of knows/owns/member/... springs
const LINK_DIST_INTERACTION = 80 // base resting length of interaction springs
const LINK_DIST_RELATIONSHIP = 95 // base resting length of explicit relationship springs
const STRUCTURE_PULL = 0.045 // weak: structure only scaffolds
const INTERACTION_PULL = 0.25 // per-interaction clustering pull, capped at 1
const RELATIONSHIP_PULL = 0.16 // per-strength-point clustering pull, capped at 1
const RADIAL_PULL = 0.048 // faint band bias to stay legible
const DEFAULT_ITERATIONS = 300

interface SimNode extends SimulationNodeDatum {
  id: string
  kind: GraphNodeKind
  label: string
  relationshipStrength?: number | null
  band: number
  radius: number
  degree: number
  weightedDegree: number
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  kind: string
  weight?: number
  interactionId?: string
  relationshipId?: string
  relationshipKind?: string
  direction?: RelationshipDirection
  strength?: number
  notes?: string | null
  endedOn?: string | null
}

/** Clamp an edge's closeness strength to 1–5, treating unscored edges as 3. */
export function clampRelationshipStrength(strength: number | undefined): number {
  if (strength === undefined || !Number.isFinite(strength)) return 3
  return Math.max(1, Math.min(5, strength))
}

function nodeRadiusFor(
  kind: GraphNodeKind,
  weightedDegree: number,
  relationshipStrength?: number | null,
): number {
  const boost = Math.log2(1 + weightedDegree)
  switch (kind) {
    case 'self':
      return 15
    case 'project':
      return Math.min(13.5, 8 + boost * 1.45)
    case 'organization':
      return Math.min(13, 7 + boost * 1.5)
    case 'person': {
      const level = normalizeStrengthLevel(relationshipStrength)
      const strengthBoost = level > 0 ? (level - 1) * 0.65 : 0
      return Math.min(13.5, 6 + boost * 1.65 + strengthBoost)
    }
    case 'task':
    case 'document':
    case 'memory':
      return Math.min(9, 5 + boost * 1.1)
  }
}

function importanceScoreFor(node: SimNode): number {
  if (node.kind === 'self') return Number.POSITIVE_INFINITY
  const kindBonus =
    node.kind === 'project'
      ? 1.6
      : node.kind === 'organization'
        ? 1.1
        : node.kind === 'person'
          ? 0.4 + normalizeStrengthLevel(node.relationshipStrength) * 0.45
          : 0
  return node.weightedDegree + kindBonus
}

/** Deterministically seed origin-centered positions from a radial placement. */
function seedPositions(nodes: SimNode[]): void {
  const byBand = new Map<number, SimNode[]>()
  for (const node of nodes) {
    const group = byBand.get(node.band) ?? []
    group.push(node)
    byBand.set(node.band, group)
  }
  for (const [band, group] of byBand) {
    const radius = BAND_RADIUS[band] ?? BAND_RADIUS[BAND_RADIUS.length - 1]!
    const phase = BAND_PHASE[band] ?? 0
    group.forEach((node, index) => {
      if (radius === 0) {
        node.x = 0
        node.y = 0
        return
      }
      const angle = phase + (2 * Math.PI * index) / group.length
      node.x = radius * Math.cos(angle)
      node.y = radius * Math.sin(angle)
    })
  }
}

export function layoutGraph(graph: Graph, options: LayoutOptions = {}): GraphLayout {
  const validNodeIds = new Set(graph.nodes.map((node) => node.id))
  const neighbors = new Map<string, Set<string>>()
  const weightedDegrees = new Map<string, number>()

  // forceLink throws on an unknown endpoint, so only wire edges whose endpoints
  // are present nodes (this also preserves the "drop dangling edges" contract).
  const simLinks: SimLink[] = []
  for (const edge of graph.edges) {
    if (!validNodeIds.has(edge.source) || !validNodeIds.has(edge.target)) continue
    const link: SimLink = { source: edge.source, target: edge.target, kind: edge.kind }
    if (edge.weight !== undefined) link.weight = edge.weight
    if (edge.interactionId !== undefined) link.interactionId = edge.interactionId
    if (edge.relationshipId !== undefined) link.relationshipId = edge.relationshipId
    if (edge.relationshipKind !== undefined) link.relationshipKind = edge.relationshipKind
    if (edge.direction !== undefined) link.direction = edge.direction
    if (edge.strength !== undefined) link.strength = edge.strength
    if (edge.notes !== undefined) link.notes = edge.notes
    if (edge.endedOn !== undefined) link.endedOn = edge.endedOn
    simLinks.push(link)

    const sourceNeighbors = neighbors.get(edge.source) ?? new Set<string>()
    sourceNeighbors.add(edge.target)
    neighbors.set(edge.source, sourceNeighbors)

    const targetNeighbors = neighbors.get(edge.target) ?? new Set<string>()
    targetNeighbors.add(edge.source)
    neighbors.set(edge.target, targetNeighbors)

    const edgeWeight =
      edge.kind === 'interaction'
        ? 1.5 + Math.log2(1 + (edge.weight ?? 1))
        : edge.kind === 'relationship'
          ? 1.25 + clampRelationshipStrength(edge.strength) * 0.55
          : 1
    weightedDegrees.set(edge.source, (weightedDegrees.get(edge.source) ?? 0) + edgeWeight)
    weightedDegrees.set(edge.target, (weightedDegrees.get(edge.target) ?? 0) + edgeWeight)
  }

  // Leave room for monograms in smaller graphs without expanding dense ones.
  const markerScale = Math.max(1, Math.min(2, 2 - (graph.nodes.length - 30) / 90))
  const simNodes: SimNode[] = graph.nodes.map((node) => {
    const degree = neighbors.get(node.id)?.size ?? 0
    const weightedDegree = weightedDegrees.get(node.id) ?? 0
    const simNode: SimNode = {
      id: node.id,
      kind: node.kind,
      label: node.label,
      band: BAND_FOR_KIND[node.kind],
      radius: nodeRadiusFor(node.kind, weightedDegree, node.relationshipStrength) * markerScale,
      degree,
      weightedDegree,
    }
    if (node.relationshipStrength !== undefined) {
      simNode.relationshipStrength = node.relationshipStrength
    }
    return simNode
  })

  // Pin the self row at the origin so it stays the visual center.
  for (const node of simNodes) {
    if (node.kind === 'self') {
      node.fx = 0
      node.fy = 0
    }
  }

  seedPositions(simNodes)

  const simulation = forceSimulation(simNodes)
    .force(
      'link',
      forceLink<SimNode, SimLink>(simLinks)
        .id((node) => node.id)
        .distance((link) => {
          if (link.kind === 'interaction') {
            return LINK_DIST_INTERACTION / (1 + (link.weight ?? 1))
          }
          if (link.kind === 'relationship') {
            const strength = clampRelationshipStrength(link.strength)
            return LINK_DIST_RELATIONSHIP / (0.65 + (strength / 5) * 1.1)
          }
          return LINK_DIST_STRUCTURE
        })
        .strength((link) => {
          if (link.kind === 'interaction') {
            return Math.min(1, INTERACTION_PULL * (link.weight ?? 1))
          }
          if (link.kind === 'relationship') {
            return Math.min(1, RELATIONSHIP_PULL * clampRelationshipStrength(link.strength))
          }
          return STRUCTURE_PULL
        }),
    )
    .force('charge', forceManyBody().strength(CHARGE))
    .force(
      'collide',
      forceCollide<SimNode>((node) => node.radius + COLLIDE_PADDING),
    )
    .force(
      'radial',
      forceRadial<SimNode>((node) => BAND_RADIUS[node.band] ?? 0, 0, 0).strength(RADIAL_PULL),
    )
    .stop()

  // Keep layout responsive on very dense graphs when users opt into all nodes.
  const iterations =
    simNodes.length > 350 ? 140 : simNodes.length > 180 ? 220 : DEFAULT_ITERATIONS
  for (let i = 0; i < iterations; i += 1) simulation.tick()

  // Deterministic importance ordering for clean top-N label culling.
  const rankedNodes = [...simNodes].sort((a, b) => {
    const diff = importanceScoreFor(b) - importanceScoreFor(a)
    if (diff !== 0) return diff
    const labelDiff = a.label.localeCompare(b.label)
    if (labelDiff !== 0) return labelDiff
    return a.id.localeCompare(b.id)
  })
  const rankById = new Map<string, number>()
  rankedNodes.forEach((node, index) => rankById.set(node.id, index))

  // Size the canvas around the settled extent, keeping the origin (self) centered.
  let maxAbsX = 0
  let maxAbsY = 0
  for (const node of simNodes) {
    maxAbsX = Math.max(maxAbsX, Math.abs(node.x ?? 0))
    maxAbsY = Math.max(maxAbsY, Math.abs(node.y ?? 0))
  }
  const width = Math.max(options.width ?? DEFAULT_WIDTH, 2 * (maxAbsX + OUTER_MARGIN))
  const height = Math.max(options.height ?? DEFAULT_HEIGHT, 2 * (maxAbsY + OUTER_MARGIN))
  const cx = width / 2
  const cy = height / 2

  const positioned = new Map<string, PositionedNode>()
  for (const node of simNodes) {
    const positionedNode: PositionedNode = {
      id: node.id,
      kind: node.kind,
      label: node.label,
      x: cx + (node.x ?? 0),
      y: cy + (node.y ?? 0),
      radius: node.radius,
      degree: node.degree,
      importanceRank: rankById.get(node.id) ?? simNodes.length,
    }
    if (node.relationshipStrength !== undefined) {
      positionedNode.relationshipStrength = node.relationshipStrength
    }
    positioned.set(node.id, positionedNode)
  }

  // After ticking, forceLink has replaced each link's source/target with the
  // resolved node objects.
  const edges: PositionedEdge[] = []
  for (const link of simLinks) {
    const source = positioned.get((link.source as SimNode).id)
    const target = positioned.get((link.target as SimNode).id)
    if (!source || !target) continue
    const positionedEdge: PositionedEdge = { source, target, kind: link.kind }
    if (link.weight !== undefined) positionedEdge.weight = link.weight
    if (link.interactionId !== undefined) positionedEdge.interactionId = link.interactionId
    if (link.relationshipId !== undefined) positionedEdge.relationshipId = link.relationshipId
    if (link.relationshipKind !== undefined) positionedEdge.relationshipKind = link.relationshipKind
    if (link.direction !== undefined) positionedEdge.direction = link.direction
    if (link.strength !== undefined) positionedEdge.strength = link.strength
    if (link.notes !== undefined) positionedEdge.notes = link.notes
    if (link.endedOn !== undefined) positionedEdge.endedOn = link.endedOn
    edges.push(positionedEdge)
  }

  return { width, height, nodes: [...positioned.values()], edges }
}
