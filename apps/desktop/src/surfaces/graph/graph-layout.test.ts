import { describe, expect, it } from 'vitest'
import type { Graph } from '@local-brain/core'
import { centerViewportOnNode, zoomViewportAroundPoint } from './graph-geometry'
import { layoutGraph } from './graph-layout'
import { DEFAULT_VISIBLE_KINDS, filterGraphForView, type VisibleGraphFilterKind } from './graph-nodes'

const GRAPH: Graph = {
  selfId: 'self',
  nodes: [
    { id: 'self', kind: 'self', label: 'You' },
    { id: 'p1', kind: 'person', label: 'Alex' },
    { id: 'p2', kind: 'person', label: 'Jordan' },
    { id: 'proj', kind: 'project', label: 'Partnership' },
    { id: 'org', kind: 'organization', label: 'Northwind' },
  ],
  edges: [
    { source: 'self', target: 'p1', kind: 'knows' },
    { source: 'self', target: 'proj', kind: 'owns' },
    { source: 'p1', target: 'org', kind: 'affiliation' },
    // An edge to a node that isn't present must be dropped.
    { source: 'self', target: 'ghost', kind: 'knows' },
  ],
}

describe('layoutGraph', () => {
  it('places the self node at the exact center', () => {
    const layout = layoutGraph(GRAPH, { width: 800, height: 600 })
    const self = layout.nodes.find((node) => node.kind === 'self')
    expect(self).toBeDefined()
    expect(self?.x).toBe(400)
    expect(self?.y).toBe(300)
    expect(self?.radius).toBeGreaterThan(7)
  })

  it('positions every node and is deterministic', () => {
    const a = layoutGraph(GRAPH)
    const b = layoutGraph(GRAPH)
    expect(a.nodes).toHaveLength(5)
    expect(a.nodes).toEqual(b.nodes)
    // No NaNs leaked from the trig.
    expect(a.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true)
  })

  it('keeps only edges whose endpoints are present nodes', () => {
    const layout = layoutGraph(GRAPH)
    expect(layout.edges).toHaveLength(3)
    expect(layout.edges.some((edge) => edge.target.id === 'ghost')).toBe(false)
    // Edge endpoints resolve to positioned nodes.
    expect(layout.edges.every((edge) => 'x' in edge.source && 'x' in edge.target)).toBe(true)
  })

  it('places people at distinct, non-overlapping positions', () => {
    const layout = layoutGraph(GRAPH)
    const people = layout.nodes.filter((node) => node.kind === 'person')
    expect(people).toHaveLength(2)
    const [a, b] = people
    expect(a?.x === b?.x && a?.y === b?.y).toBe(false)
    // The collision force keeps them measurably apart.
    expect(Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0))).toBeGreaterThan(10)
  })

  it('pulls people who share interactions closer than unconnected people', () => {
    const graph: Graph = {
      selfId: 'self',
      nodes: [
        { id: 'self', kind: 'self', label: 'You' },
        { id: 'a', kind: 'person', label: 'A' },
        { id: 'b', kind: 'person', label: 'B' },
        { id: 'c', kind: 'person', label: 'C' },
      ],
      edges: [
        { source: 'self', target: 'a', kind: 'knows' },
        { source: 'self', target: 'b', kind: 'knows' },
        { source: 'self', target: 'c', kind: 'knows' },
        // A and B interact often; C interacts with neither.
        { source: 'a', target: 'b', kind: 'interaction', weight: 5, interactionId: 'i1' },
      ],
    }
    const byId = new Map(layoutGraph(graph).nodes.map((node) => [node.id, node]))
    const dist = (p: string, q: string): number => {
      const a = byId.get(p)
      const b = byId.get(q)
      return Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0))
    }
    expect(dist('a', 'b')).toBeLessThan(dist('a', 'c'))
  })

  it('sizes and ranks higher-degree hubs above leaf nodes', () => {
    const graph: Graph = {
      selfId: 'self',
      nodes: [
        { id: 'self', kind: 'self', label: 'You' },
        { id: 'hub', kind: 'person', label: 'Hub Person' },
        { id: 'leaf', kind: 'person', label: 'Leaf Person' },
        { id: 'o1', kind: 'organization', label: 'Org 1' },
        { id: 'o2', kind: 'organization', label: 'Org 2' },
        { id: 'o3', kind: 'organization', label: 'Org 3' },
      ],
      edges: [
        { source: 'self', target: 'hub', kind: 'knows' },
        { source: 'self', target: 'leaf', kind: 'knows' },
        { source: 'hub', target: 'o1', kind: 'affiliation' },
        { source: 'hub', target: 'o2', kind: 'affiliation' },
        { source: 'hub', target: 'o3', kind: 'affiliation' },
      ],
    }
    const layout = layoutGraph(graph)
    const self = layout.nodes.find((node) => node.id === 'self')
    const hub = layout.nodes.find((node) => node.id === 'hub')
    const leaf = layout.nodes.find((node) => node.id === 'leaf')

    expect(self?.importanceRank).toBe(0)
    expect(hub?.radius).toBeGreaterThan(leaf?.radius ?? 99)
    expect(hub?.importanceRank).toBeLessThan(leaf?.importanceRank ?? 0)
  })

  it('handles a self-only graph without NaNs and keeps self centered', () => {
    const layout = layoutGraph({
      selfId: 'self',
      nodes: [{ id: 'self', kind: 'self', label: 'You' }],
      edges: [],
    })
    expect(layout.nodes).toHaveLength(1)
    const self = layout.nodes[0]
    expect(Number.isFinite(self?.x) && Number.isFinite(self?.y)).toBe(true)
    expect(layout.width).toBe(880)
    expect(layout.height).toBe(760)
    expect(self?.x).toBe(440)
    expect(self?.y).toBe(380)
  })

  it('carries interaction weight and target through to positioned edges', () => {
    const graph: Graph = {
      selfId: 'self',
      nodes: [
        { id: 'self', kind: 'self', label: 'You' },
        { id: 'p1', kind: 'person', label: 'Alex' },
      ],
      edges: [
        { source: 'self', target: 'p1', kind: 'interaction', weight: 4, interactionId: 'int9' },
      ],
    }
    const edge = layoutGraph(graph).edges.find((candidate) => candidate.kind === 'interaction')
    expect(edge?.weight).toBe(4)
    expect(edge?.interactionId).toBe('int9')
  })

  it('expands the canvas instead of dropping dense node sets', () => {
    const graph: Graph = {
      selfId: 'self',
      nodes: [
        { id: 'self', kind: 'self', label: 'You' },
        ...Array.from({ length: 420 }, (_, index) => ({
          id: `person-${index}`,
          kind: 'person' as const,
          label: `Person ${index}`,
        })),
      ],
      edges: [],
    }

    const layout = layoutGraph(graph)

    expect(layout.nodes).toHaveLength(graph.nodes.length)
    expect(layout.width).toBeGreaterThan(880)
    expect(layout.height).toBeGreaterThan(760)
  })

  it('centers and zooms the viewport accurately around focus points', () => {
    const centered = centerViewportOnNode({ width: 880, height: 760 }, { x: 200, y: 150 }, 1.5)
    expect(centered.scale).toBe(1.5)
    expect(centered.offsetX + 200 * centered.scale).toBeCloseTo(440, 5)
    expect(centered.offsetY + 150 * centered.scale).toBeCloseTo(380, 5)

    const zoomed = zoomViewportAroundPoint(
      { offsetX: 0, offsetY: 0, scale: 1 },
      { x: 440, y: 380 },
      1.25,
    )
    expect(zoomed.scale).toBe(1.25)
    expect(zoomed.offsetX + 440 * zoomed.scale).toBeCloseTo(440, 5)
    expect(zoomed.offsetY + 380 * zoomed.scale).toBeCloseTo(380, 5)
  })

  it('clusters explicit relationship edges proportionally to strength and preserves metadata', () => {
    const graph: Graph = {
      selfId: 'self',
      nodes: [
        { id: 'self', kind: 'self', label: 'You' },
        { id: 'a', kind: 'person', label: 'Alice', relationshipStrength: 5 },
        { id: 'b', kind: 'person', label: 'Bob', relationshipStrength: 4 },
        { id: 'c', kind: 'person', label: 'Charlie', relationshipStrength: 1 },
      ],
      edges: [
        { source: 'self', target: 'a', kind: 'knows' },
        { source: 'self', target: 'b', kind: 'knows' },
        { source: 'self', target: 'c', kind: 'knows' },
        {
          source: 'a',
          target: 'b',
          kind: 'relationship',
          relationshipId: 'rel-1',
          relationshipKind: 'close_friend',
          direction: 'undirected',
          strength: 5,
          notes: 'College roommates',
        },
      ],
    }

    const layout = layoutGraph(graph)
    const byId = new Map(layout.nodes.map((node) => [node.id, node]))
    const dist = (p: string, q: string): number => {
      const n1 = byId.get(p)
      const n2 = byId.get(q)
      return Math.hypot((n1?.x ?? 0) - (n2?.x ?? 0), (n1?.y ?? 0) - (n2?.y ?? 0))
    }

    expect(dist('a', 'b')).toBeLessThan(dist('a', 'c'))

    const relEdge = layout.edges.find((edge) => edge.kind === 'relationship')
    expect(relEdge).toMatchObject({
      relationshipId: 'rel-1',
      relationshipKind: 'close_friend',
      direction: 'undirected',
      strength: 5,
      notes: 'College roommates',
    })
  })

  it('scales person radius and importance rank by relationshipStrength', () => {
    const graph: Graph = {
      selfId: 'self',
      nodes: [
        { id: 'self', kind: 'self', label: 'You' },
        { id: 'close', kind: 'person', label: 'Close Contact', relationshipStrength: 5 },
        { id: 'weak', kind: 'person', label: 'Acquaintance', relationshipStrength: 1 },
      ],
      edges: [
        { source: 'self', target: 'close', kind: 'knows' },
        { source: 'self', target: 'weak', kind: 'knows' },
      ],
    }

    const layout = layoutGraph(graph)
    const closeNode = layout.nodes.find((node) => node.id === 'close')
    const weakNode = layout.nodes.find((node) => node.id === 'weak')

    expect(closeNode?.relationshipStrength).toBe(5)
    expect(weakNode?.relationshipStrength).toBe(1)
    expect(closeNode?.radius).toBeGreaterThan(weakNode?.radius ?? 99)
    expect(closeNode?.importanceRank).toBeLessThan(weakNode?.importanceRank ?? 0)
  })
})

describe('filterGraphForView', () => {
  const SAMPLE_GRAPH: Graph = {
    selfId: 'self',
    nodes: [
      { id: 'self', kind: 'self', label: 'You' },
      { id: 'p-strong', kind: 'person', label: 'Strong Contact', relationshipStrength: 5 },
      { id: 'p-mid', kind: 'person', label: 'Mid Contact', relationshipStrength: 3 },
      { id: 'p-weak', kind: 'person', label: 'Weak Contact', relationshipStrength: 1 },
      { id: 'p-unscored', kind: 'person', label: 'Unscored Contact', relationshipStrength: null },
      { id: 'org1', kind: 'organization', label: 'Acme' },
    ],
    edges: [
      { source: 'self', target: 'p-strong', kind: 'knows' },
      { source: 'self', target: 'p-mid', kind: 'knows' },
      { source: 'self', target: 'p-weak', kind: 'knows' },
      { source: 'self', target: 'p-unscored', kind: 'knows' },
      { source: 'p-strong', target: 'p-mid', kind: 'relationship', relationshipKind: 'friend', strength: 4 },
      { source: 'p-weak', target: 'org1', kind: 'affiliation' },
    ],
  }

  it('includes explicit relationship edges by default and hides them when toggled off', () => {
    const defaultKinds = new Set<VisibleGraphFilterKind>(DEFAULT_VISIBLE_KINDS)
    const withRels = filterGraphForView(SAMPLE_GRAPH, defaultKinds, false)
    expect(withRels.filtered.edges.some((edge) => edge.kind === 'relationship')).toBe(true)

    const withoutRelKind = new Set<VisibleGraphFilterKind>(
      DEFAULT_VISIBLE_KINDS.filter((kind) => kind !== 'relationship'),
    )
    const withoutRels = filterGraphForView(SAMPLE_GRAPH, withoutRelKind, false)
    expect(withoutRels.filtered.edges.some((edge) => edge.kind === 'relationship')).toBe(false)
  })

  it('filters non-self people by minStrength while keeping self and preserved intro-path nodes', () => {
    const defaultKinds = new Set<VisibleGraphFilterKind>(DEFAULT_VISIBLE_KINDS)

    const onlyFourPlus = filterGraphForView(SAMPLE_GRAPH, defaultKinds, false, { minStrength: 4 })
    const fourPlusIds = new Set(onlyFourPlus.filtered.nodes.map((node) => node.id))
    expect(fourPlusIds.has('self')).toBe(true)
    expect(fourPlusIds.has('p-strong')).toBe(true)
    expect(fourPlusIds.has('p-mid')).toBe(false)
    expect(fourPlusIds.has('p-weak')).toBe(false)
    expect(fourPlusIds.has('p-unscored')).toBe(false)

    // Preserved intro-path nodes survive even when below minStrength.
    const withPreservedIntro = filterGraphForView(SAMPLE_GRAPH, defaultKinds, false, {
      minStrength: 4,
      preservedNodeIds: new Set(['self', 'p-mid', 'p-weak']),
    })
    const preservedIds = new Set(withPreservedIntro.filtered.nodes.map((node) => node.id))
    expect(preservedIds.has('self')).toBe(true)
    expect(preservedIds.has('p-strong')).toBe(true)
    expect(preservedIds.has('p-mid')).toBe(true)
    expect(preservedIds.has('p-weak')).toBe(true)
    expect(preservedIds.has('p-unscored')).toBe(false)
  })
})
