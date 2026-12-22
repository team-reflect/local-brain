// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { InspectorSheetProvider, useInspector } from './inspector-sheet'

const routerMock = vi.hoisted(() => ({
  navigate: vi.fn(),
  entryKey: 'entry-1',
}))

vi.mock('../routing/router', () => ({
  useRouter: () => ({
    navigate: routerMock.navigate,
    entryKey: routerMock.entryKey,
  }),
}))

function TriggerHarness(): ReactNode {
  const { target, openInspector, closeInspector } = useInspector()
  return (
    <div>
      <button type="button" onClick={() => openInspector({ kind: 'person', id: 'person-42' })}>
        Inspect person
      </button>
      <button type="button" onClick={closeInspector}>
        Manual close
      </button>
      <span data-testid="active-target">{target ? `${target.kind}:${target.id}` : 'none'}</span>
    </div>
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  routerMock.entryKey = 'entry-1'
})

describe('InspectorSheetProvider', () => {
  it('opens a right-hand sheet, expands to full route, and closes cleanly', () => {
    render(
      <InspectorSheetProvider
        renderers={{
          person: (id) => <div data-testid="person-preview">Person preview {id}</div>,
        }}
      >
        <TriggerHarness />
      </InspectorSheetProvider>,
    )

    expect(screen.getByTestId('active-target').textContent).toBe('none')

    fireEvent.click(screen.getByRole('button', { name: 'Inspect person' }))

    expect(screen.getByTestId('active-target').textContent).toBe('person:person-42')
    expect(screen.getByTestId('person-preview').textContent).toBe('Person preview person-42')

    fireEvent.click(screen.getByRole('button', { name: 'Expand to full page' }))

    expect(routerMock.navigate).toHaveBeenCalledWith({ kind: 'person', id: 'person-42' })
    expect(screen.getByTestId('active-target').textContent).toBe('none')
  })

  it('closes when clicking the close button', () => {
    render(
      <InspectorSheetProvider
        renderers={{
          person: (id) => <div data-testid="person-preview">{id}</div>,
        }}
      >
        <TriggerHarness />
      </InspectorSheetProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Inspect person' }))
    expect(screen.getByTestId('person-preview')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }))
    expect(screen.getByTestId('active-target').textContent).toBe('none')
  })

  it('returns a safe no-op hook when rendered without a provider', () => {
    render(<TriggerHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Inspect person' }))
    expect(screen.getByTestId('active-target').textContent).toBe('none')
  })

  it('leaves an edited field on the first Escape and closes on the next', () => {
    const onBlur = vi.fn()
    render(
      <InspectorSheetProvider
        renderers={{ person: () => <textarea aria-label="Notes" onBlur={onBlur} /> }}
      >
        <TriggerHarness />
      </InspectorSheetProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Inspect person' }))
    const notes = screen.getByRole('textbox', { name: 'Notes' })
    notes.focus()

    fireEvent.keyDown(notes, { key: 'Escape' })
    expect(screen.getByTestId('active-target').textContent).toBe('person:person-42')
    expect(onBlur).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.getByTestId('active-target').textContent).toBe('none')
  })
})
