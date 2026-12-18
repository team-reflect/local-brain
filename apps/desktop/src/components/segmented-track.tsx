import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

interface Drag {
  pointer: number
  start: number
  offset: number
  dragging: boolean
}

function alignSelection(track: HTMLElement): void {
  const item = track.querySelector<HTMLElement>('.lb-segmented-item-active')
  if (!item || !item.offsetWidth) {
    delete track.dataset['measured']
    return
  }
  track.style.setProperty('--segment-x', `${item.offsetLeft}px`)
  track.style.setProperty('--segment-width', `${item.offsetWidth}px`)
  track.dataset['measured'] = 'true'
}

function selectItem(item: HTMLElement): void {
  const target = item.querySelector<HTMLInputElement>('input') ?? item
  target.focus({ preventScroll: true })
  target.click()
}

/**
 * A sliding selection behind ordinary buttons or labeled native radios.
 * Children own selection state and activation, including routed navigation.
 */
export function SegmentedTrack({
  label,
  role = 'group',
  children,
}: {
  label: string
  role?: 'group' | 'navigation' | 'radiogroup'
  children: ReactNode
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)

  useLayoutEffect(() => {
    const track = ref.current
    if (!track) return
    const align = () => {
      if (!drag.current?.dragging) alignSelection(track)
    }
    align()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(align)
    for (const item of track.children) observer.observe(item)
    return () => observer.disconnect()
  }, [children])

  function start(event: PointerEvent<HTMLDivElement>): void {
    if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return
    const item = event.target.closest<HTMLElement>('.lb-segmented-item')
    if (!item || item.matches(':disabled')) return
    const active = event.currentTarget.querySelector<HTMLElement>('.lb-segmented-item-active')
    if (!active) return
    drag.current = {
      pointer: event.pointerId,
      start: event.clientX,
      offset: active === item ? event.clientX - item.getBoundingClientRect().left : active.offsetWidth / 2,
      dragging: false,
    }
    item.setPointerCapture(event.pointerId)
  }

  function move(event: PointerEvent<HTMLDivElement>): void {
    const gesture = drag.current
    if (!gesture || gesture.pointer !== event.pointerId) return
    const track = event.currentTarget
    if (!gesture.dragging) {
      if (Math.abs(event.clientX - gesture.start) < 4) return
      gesture.dragging = true
      // Retarget release to the group so the initial button won't also click.
      track.setPointerCapture(event.pointerId)
      track.dataset['dragging'] = 'true'
    }
    const width = track.querySelector<HTMLElement>('.lb-segmented-item-active')?.offsetWidth ?? 0
    const x = event.clientX - track.getBoundingClientRect().left - gesture.offset
    track.style.setProperty('--segment-x', `${Math.max(3, Math.min(x, track.clientWidth - width - 3))}px`)
  }

  function end(event: PointerEvent<HTMLDivElement>): void {
    const gesture = drag.current
    if (!gesture || gesture.pointer !== event.pointerId) return
    drag.current = null
    if (!gesture.dragging) return
    const track = event.currentTarget
    delete track.dataset['dragging']
    const bounds = track.getBoundingClientRect()
    if (event.type === 'pointerup' && event.clientY >= bounds.top - 24 && event.clientY <= bounds.bottom + 24) {
      const items = Array.from(track.querySelectorAll<HTMLElement>('.lb-segmented-item'))
      const target = items.find((item) => item.getBoundingClientRect().right >= event.clientX) ?? items.at(-1)
      if (target && !target.matches(':disabled')) selectItem(target)
    }
    alignSelection(track)
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>): void {
    // Radios already support arrow keys and roving focus in the browser.
    if (role === 'radiogroup' || event.metaKey || event.altKey || event.ctrlKey) return
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
    const index = buttons.findIndex((item) => item === event.target)
    if (index < 0) return
    event.preventDefault()
    const next = buttons[(index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length]
    if (next) selectItem(next)
  }

  return (
    <div
      ref={ref}
      role={role}
      aria-label={label}
      className="lb-segmented-track lb-sliding"
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={(event) => { if (event.target === event.currentTarget) end(event) }}
      onKeyDown={keyDown}
    >
      {children}
    </div>
  )
}
