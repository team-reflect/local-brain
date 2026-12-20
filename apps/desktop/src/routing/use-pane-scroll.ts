import { useLayoutEffect, useRef, type RefObject } from 'react'
import { useRouter } from './router'

const RESTORE_WINDOW_MS = 2000

/** Remember a pane's vertical position per history entry and restore it when content is ready. */
export function usePaneScroll(name: string, ready: boolean): RefObject<HTMLElement | null> {
  const { paneScroll } = useRouter()
  const ref = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    const pane = ref.current
    if (!ready || !pane) return

    let stacked = true
    let clamped: number | null = null
    let deadline: number | undefined
    const isStacked = () => getComputedStyle(pane).overflowY === 'visible'
    const content = new MutationObserver(() => restore())
    const stop = (): void => {
      content.disconnect()
      window.clearTimeout(deadline)
      clamped = null
    }

    // The schedule and suggestions can arrive after the brief. Never save
    // an intermediate offset caused by restoring against shorter content.
    const restore = (): void => {
      const target = paneScroll.get(name) ?? 0
      pane.scrollTop = target
      if (pane.scrollTop >= target - 1) stop()
      else clamped = pane.scrollTop
    }
    const syncLayout = (): void => {
      const next = isStacked()
      if (stacked === next) return
      stacked = next
      stop()
      if (stacked) return
      restore()
      if (clamped !== null) {
        content.observe(pane, { childList: true, subtree: true, characterData: true })
        deadline = window.setTimeout(stop, RESTORE_WINDOW_MS)
      }
    }
    const save = (): void => {
      const top = pane.scrollTop
      // The browser can reset the offset before the resize notification.
      if (stacked || top === clamped || (top === 0 && isStacked())) return
      if (clamped !== null) stop()
      paneScroll.set(name, top)
    }

    syncLayout()
    const layout = new ResizeObserver(syncLayout)
    layout.observe(pane)
    pane.addEventListener('scroll', save)
    return () => {
      stop()
      layout.disconnect()
      pane.removeEventListener('scroll', save)
    }
  }, [name, paneScroll, ready])

  return ref
}
