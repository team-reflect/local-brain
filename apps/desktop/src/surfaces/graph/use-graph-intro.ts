import { useCallback, useMemo, useState } from 'react'
import type { Graph, IntroPath, IntroPathResult, IntroTarget } from '@local-brain/core'
import { useIntroPaths } from '../../lib/queries'
import { undirectedEdgeKey } from './graph-nodes'

const GRAPH_INTRO_OPTIONS = { maxHops: 2, limit: 5 } as const
const EMPTY_INTRO_PATHS: readonly IntroPath[] = []

/** One person-to-person or person-to-organization step highlighted on the canvas. */
export interface IntroPathHighlightEdge {
  sourceId: string
  targetId: string
  /** Whether the step belongs to the selected path rather than an alternate. */
  isPrimary: boolean
}

export interface GraphIntro {
  /** The chosen target, kept even while it is missing from the current graph. */
  requestedTarget: IntroTarget | null
  /** The chosen target when it exists in the current graph. */
  target: IntroTarget | null
  targetLabel: string
  result: IntroPathResult | undefined
  isLoading: boolean
  isError: boolean
  selectedPathIndex: number
  /** Nodes on any path plus self and the target, or `null` outside intro mode. */
  nodeIds: ReadonlySet<string> | null
  edges: readonly IntroPathHighlightEdge[]
  selectTarget: (target: IntroTarget) => void
  selectPath: (index: number) => void
  clear: () => void
}

/** Merge ranked intro paths into unique highlight edges, preferring the selected path. */
export function introPathHighlightEdges(
  paths: readonly IntroPath[],
  target: IntroTarget,
  selectedPathIndex: number,
): IntroPathHighlightEdge[] {
  const byPair = new Map<string, IntroPathHighlightEdge>()
  const recordEdge = (a: string, b: string, isPrimary: boolean): void => {
    const key = undirectedEdgeKey(a, b)
    const existing = byPair.get(key)
    if (!existing || (isPrimary && !existing.isPrimary)) {
      const [sourceId, targetId] = a < b ? [a, b] : [b, a]
      byPair.set(key, { sourceId, targetId, isPrimary })
    }
  }

  paths.forEach((path, index) => {
    const isPrimary = index === selectedPathIndex
    for (const hop of path.hops) {
      recordEdge(hop.fromPersonId, hop.toPersonId, isPrimary)
    }
    if (target.kind === 'organization') {
      recordEdge(path.targetPerson.id, target.id, isPrimary)
    }
  })

  return [...byPair.values()]
}

/** Warm-intro mode for the graph: the chosen target, its ranked paths and what to highlight. */
export function useGraphIntro(graph: Graph | undefined): GraphIntro {
  const [requestedTarget, setRequestedTarget] = useState<IntroTarget | null>(null)
  const [requestedPathIndex, setRequestedPathIndex] = useState(0)

  const target = useMemo<IntroTarget | null>(() => {
    if (!requestedTarget || !graph) return requestedTarget
    const exists = graph.nodes.some(
      (node) => node.id === requestedTarget.id && node.kind === requestedTarget.kind,
    )
    return exists ? requestedTarget : null
  }, [graph, requestedTarget])

  const query = useIntroPaths(target, GRAPH_INTRO_OPTIONS)
  const paths = query.data?.paths ?? EMPTY_INTRO_PATHS
  const selectedPathIndex =
    paths.length === 0 ? 0 : Math.min(requestedPathIndex, paths.length - 1)

  const targetLabel = useMemo(() => {
    if (!target || !graph) return ''
    return graph.nodes.find((node) => node.id === target.id)?.label ?? target.id
  }, [graph, target])

  const selfId = graph?.selfId
  const nodeIds = useMemo<ReadonlySet<string> | null>(() => {
    if (!target) return null
    const ids = new Set<string>([target.id])
    if (selfId) ids.add(selfId)
    for (const path of paths) {
      for (const nodeId of path.nodeIds) ids.add(nodeId)
    }
    return ids
  }, [paths, selfId, target])

  const edges = useMemo(
    () => (target ? introPathHighlightEdges(paths, target, selectedPathIndex) : []),
    [paths, selectedPathIndex, target],
  )

  const selectTarget = useCallback((next: IntroTarget): void => {
    setRequestedTarget(next)
    setRequestedPathIndex(0)
  }, [])

  const clear = useCallback((): void => {
    setRequestedTarget(null)
    setRequestedPathIndex(0)
  }, [])

  return {
    requestedTarget,
    target,
    targetLabel,
    result: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    selectedPathIndex,
    nodeIds,
    edges,
    selectTarget,
    selectPath: setRequestedPathIndex,
    clear,
  }
}
