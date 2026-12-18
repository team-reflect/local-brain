// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SegmentedTrack } from './segmented-track'

afterEach(cleanup)

function Filters({ onSelect }: { onSelect: (value: string) => void }) {
  const [active, setActive] = useState('Open')
  return (
    <SegmentedTrack label="Filter">
      {['Open', 'Closed', 'All'].map((name) => (
        <button
          key={name}
          type="button"
          className={name === active ? 'lb-segmented-item lb-segmented-item-active' : 'lb-segmented-item'}
          aria-pressed={name === active}
          onClick={() => {
            setActive(name)
            onSelect(name)
          }}
        >
          {name}
        </button>
      ))}
    </SegmentedTrack>
  )
}

function pointer(target: HTMLElement, type: string, clientX: number): void {
  // jsdom doesn't implement pointer capture or the primary-pointer flag.
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 10 })
  fireEvent(target, Object.assign(event, { isPrimary: true, pointerId: 1 }))
}

describe('SegmentedTrack', () => {
  it('moves focus and selection together with arrow keys and preserves navigation shortcuts', () => {
    const onSelect = vi.fn()
    render(<Filters onSelect={onSelect} />)
    const open = screen.getByRole('button', { name: 'Open' })
    const closed = screen.getByRole('button', { name: 'Closed' })
    open.focus()
    fireEvent.keyDown(open, { key: 'ArrowRight', metaKey: true })
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.keyDown(open, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(closed)
    expect(closed.getAttribute('aria-pressed')).toBe('true')
    fireEvent.keyDown(closed, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(open)
    expect(onSelect.mock.calls).toEqual([['Closed'], ['Open']])
  })

  it('commits a drag on release only and restores the previous selection on cancel', () => {
    const onSelect = vi.fn()
    render(<Filters onSelect={onSelect} />)
    const track = screen.getByRole('group')
    const open = screen.getByRole('button', { name: 'Open' })
    const closed = screen.getByRole('button', { name: 'Closed' })
    Object.defineProperty(track, 'setPointerCapture', { value: vi.fn() })
    Object.defineProperty(open, 'setPointerCapture', { value: vi.fn() })
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 180, 30))
    for (const [index, item] of screen.getAllByRole('button').entries()) {
      vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(new DOMRect(index * 60, 0, 60, 30))
      Object.defineProperty(item, 'offsetWidth', { value: 60 })
    }

    pointer(open, 'pointerdown', 10)
    pointer(open, 'pointermove', 12)
    expect(track.dataset['dragging']).toBeUndefined()
    pointer(open, 'pointermove', 140)
    expect(track.dataset['dragging']).toBe('true')
    pointer(track, 'pointercancel', 140)
    expect(track.dataset['dragging']).toBeUndefined()
    expect(track.style.getPropertyValue('--segment-x')).toBe('0px')

    pointer(open, 'pointerdown', 10)
    pointer(open, 'pointermove', 85)
    expect(onSelect).not.toHaveBeenCalled()
    pointer(track, 'pointerup', 85)
    expect(onSelect.mock.calls).toEqual([['Closed']])
    expect(document.activeElement).toBe(closed)
  })
})
