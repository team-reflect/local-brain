// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { RouterProvider, useRouter } from './router'
import { usePaneScroll } from './use-pane-scroll'

function Pane({ ready }: { ready: boolean }) {
  const ref = usePaneScroll('work', ready)
  const { paneScroll } = useRouter()
  return (
    <section ref={ref} aria-label="Work">
      <button onClick={() => paneScroll.set('work', 416)}>Seed saved offset</button>
    </section>
  )
}

function setup() {
  const view = render(<RouterProvider><Pane ready={false} /></RouterProvider>)
  const pane = view.getByLabelText('Work')
  fireEvent.click(view.getByText('Seed saved offset'))
  let top = 0
  let limit = 120
  // jsdom has no geometry. Model the browser's clamp as rows arrive.
  Object.defineProperty(pane, 'scrollTop', {
    get: () => top,
    set: (value: number) => { top = Math.min(limit, value) },
  })
  return {
    pane,
    ready: () => view.rerender(<RouterProvider><Pane ready /></RouterProvider>),
    loadRows: () => {
      limit = 800
      pane.append(document.createElement('div'))
    },
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('pane scroll restoration', () => {
  it('retries a clamped position when late rows arrive without losing the saved offset', async () => {
    const { pane, ready, loadRows } = setup()
    ready()
    expect(pane.scrollTop).toBe(120)
    fireEvent.scroll(pane)
    loadRows()
    await waitFor(() => expect(pane.scrollTop).toBe(416))
  })

  it('lets a user scroll supersede a pending restore', async () => {
    const { pane, ready, loadRows } = setup()
    ready()
    fireEvent.scroll(pane, { target: { scrollTop: 35 } })
    loadRows()
    await Promise.resolve()
    expect(pane.scrollTop).toBe(35)
  })

  it('preserves the offset while stacked and reapplies it when columns return', () => {
    let resize = () => {}
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const { pane, ready, loadRows } = setup()
    pane.style.overflowY = 'visible'
    loadRows()
    ready()
    expect(pane.scrollTop).toBe(0)
    pane.style.overflowY = 'auto'
    resize()
    expect(pane.scrollTop).toBe(416)
    fireEvent.scroll(pane, { target: { scrollTop: 228 } })
    pane.style.overflowY = 'visible'
    fireEvent.scroll(pane, { target: { scrollTop: 0 } })
    resize()
    pane.style.overflowY = 'auto'
    resize()
    expect(pane.scrollTop).toBe(228)
  })
})
