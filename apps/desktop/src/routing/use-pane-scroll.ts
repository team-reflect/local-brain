import { useLayoutEffect, useRef, type RefObject, type UIEvent } from 'react'
import { useRouter } from './router'

/** Remember a pane's vertical position per history entry and restore it when content is ready. */
export function usePaneScroll(name: string, ready: boolean): {
  ref: RefObject<HTMLElement | null>
  onScroll: (event: UIEvent<HTMLElement>) => void
} {
  const { paneScroll } = useRouter()
  const ref = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    if (!ready || !ref.current) return
    ref.current.scrollTop = paneScroll.get(name) ?? 0
  }, [name, paneScroll, ready])

  return {
    ref,
    onScroll: (event) => paneScroll.set(name, event.currentTarget.scrollTop),
  }
}
