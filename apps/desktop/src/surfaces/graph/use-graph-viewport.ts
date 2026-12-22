import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import {
  centerViewportOnNode,
  clientDeltaToGraphDelta,
  clientPointToGraphPoint,
  zoomViewportAroundPoint,
  type GraphViewport,
} from './graph-geometry'
import type { GraphLayout, PositionedNode } from './graph-layout'

const DEFAULT_VIEWPORT: GraphViewport = { offsetX: 0, offsetY: 0, scale: 1 }
const DRAG_CLICK_THRESHOLD = 3

interface GraphDragState {
  pointerId: number
  clientX: number
  clientY: number
  totalDistance: number
  /** Whether we've taken pointer capture yet (deferred until an actual drag). */
  captured: boolean
}

export interface UseGraphViewportResult {
  svgRef: RefObject<SVGSVGElement | null>
  viewport: GraphViewport
  handlePointerDown: (event: ReactPointerEvent<SVGSVGElement>) => void
  handlePointerMove: (event: ReactPointerEvent<SVGSVGElement>) => void
  finishDrag: (event: ReactPointerEvent<SVGSVGElement>) => void
  consumeSuppressedClick: () => boolean
  focusNode: (node: PositionedNode) => void
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
}

/**
 * Manages pan, cursor-anchored wheel zoom, deferred pointer capture, and
 * click-suppression-after-drag for the SVG graph canvas.
 */
export function useGraphViewport(layout: GraphLayout | null): UseGraphViewportResult {
  const [viewport, setViewport] = useState<GraphViewport>(DEFAULT_VIEWPORT)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const dragRef = useRef<GraphDragState | null>(null)
  const suppressNextNodeClickRef = useRef(false)
  const suppressClickTimerRef = useRef<ReturnType<typeof window.setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current)
        suppressClickTimerRef.current = null
      }
    }
  }, [])

  // Install non-passive wheel listener before paint so the first wheel event cannot slip through.
  useLayoutEffect(() => {
    const svg = svgRef.current
    if (!svg || !layout) return undefined

    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const cursor = clientPointToGraphPoint(svg, layout, event.clientX, event.clientY)
      if (!cursor) return
      const zoomFactor = Math.exp(-event.deltaY * 0.001)
      setViewport((current) =>
        zoomViewportAroundPoint(current, cursor, current.scale * zoomFactor),
      )
    }

    svg.addEventListener('wheel', handleWheel, { passive: false })
    return () => svg.removeEventListener('wheel', handleWheel)
  }, [layout])

  const handlePointerDown = useCallback((event: ReactPointerEvent<SVGSVGElement>): void => {
    if (event.button > 0) return
    dragRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      totalDistance: 0,
      captured: false,
    }
  }, [])

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>): void => {
      if (!layout) return
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      // Released outside the canvas before capture, so pointerup never reached us.
      if (event.buttons === 0) {
        dragRef.current = null
        return
      }
      const clientDeltaX = event.clientX - drag.clientX
      const clientDeltaY = event.clientY - drag.clientY
      if (clientDeltaX === 0 && clientDeltaY === 0) return
      const graphDelta = clientDeltaToGraphDelta(
        event.currentTarget,
        layout,
        clientDeltaX,
        clientDeltaY,
      )
      if (!graphDelta) return
      const totalDistance =
        drag.totalDistance + Math.hypot(Math.abs(clientDeltaX), Math.abs(clientDeltaY))
      let captured = drag.captured
      if (!captured && totalDistance > DRAG_CLICK_THRESHOLD) {
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          event.currentTarget.setPointerCapture(event.pointerId)
        }
        captured = true
      }
      dragRef.current = {
        pointerId: drag.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        totalDistance,
        captured,
      }
      event.preventDefault()
      setViewport((current) => ({
        ...current,
        offsetX: current.offsetX + graphDelta.x,
        offsetY: current.offsetY + graphDelta.y,
      }))
    },
    [layout],
  )

  const finishDrag = useCallback((event: ReactPointerEvent<SVGSVGElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (drag.totalDistance > DRAG_CLICK_THRESHOLD) {
      suppressNextNodeClickRef.current = true
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current)
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null
        suppressNextNodeClickRef.current = false
      }, 0)
    }
    if (drag.captured && typeof event.currentTarget.releasePointerCapture === 'function') {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
  }, [])

  const consumeSuppressedClick = useCallback((): boolean => {
    if (suppressNextNodeClickRef.current) {
      suppressNextNodeClickRef.current = false
      return true
    }
    return false
  }, [])

  const focusNode = useCallback(
    (node: PositionedNode): void => {
      if (!layout) return
      setViewport((current) => centerViewportOnNode(layout, node, Math.max(current.scale, 1.45)))
    },
    [layout],
  )

  const zoomIn = useCallback((): void => {
    if (!layout) return
    const center = { x: layout.width / 2, y: layout.height / 2 }
    setViewport((current) => zoomViewportAroundPoint(current, center, current.scale * 1.25))
  }, [layout])

  const zoomOut = useCallback((): void => {
    if (!layout) return
    const center = { x: layout.width / 2, y: layout.height / 2 }
    setViewport((current) => zoomViewportAroundPoint(current, center, current.scale / 1.25))
  }, [layout])

  const fit = useCallback((): void => {
    setViewport(DEFAULT_VIEWPORT)
  }, [])

  return {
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
  }
}
