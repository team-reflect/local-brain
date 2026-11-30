// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { setBridge } from '@local-brain/core'
import { installNativeChromeBehaviors } from '../lib/window-chrome'
import { ThemeProvider, useTheme } from './theme-provider'

function ThemeHarness(): ReactNode {
  const { theme, setTheme, translucent, setTranslucent } = useTheme()
  return (
    <div>
      <span data-testid="theme">{theme}</span>
      <span data-testid="translucent">{String(translucent)}</span>
      <button type="button" onClick={() => setTheme('dark')}>
        Set dark
      </button>
      <button type="button" onClick={() => setTheme('light')}>
        Set light
      </button>
      <button type="button" onClick={() => setTheme('system')}>
        Set system
      </button>
      <button type="button" onClick={() => setTranslucent(true)}>
        Enable translucent
      </button>
      <button type="button" onClick={() => setTranslucent(false)}>
        Disable translucent
      </button>
    </div>
  )
}

describe('ThemeProvider', () => {
  beforeEach(() => {
    localStorage.clear()
    document.documentElement.classList.remove('dark')
    delete document.documentElement.dataset['translucent']
    setBridge(null)
  })

  afterEach(() => {
    cleanup()
    setBridge(null)
  })

  it('defaults to system theme and solid translucency outside macOS Tauri', () => {
    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    )

    expect(screen.getByTestId('theme').textContent).toBe('system')
    expect(screen.getByTestId('translucent').textContent).toBe('false')
    expect(document.documentElement.dataset['translucent']).toBe('false')
  })

  it('hydrates stored theme and translucency preferences from localStorage', () => {
    localStorage.setItem('appearance.theme', 'dark')
    localStorage.setItem('appearance.translucent', 'true')

    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    )

    expect(screen.getByTestId('theme').textContent).toBe('dark')
    expect(screen.getByTestId('translucent').textContent).toBe('true')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(document.documentElement.dataset['translucent']).toBe('true')
  })

  it('persists updates and syncs native window appearance when a bridge is installed', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    setBridge({
      invoke: (command, args) => {
        calls.push({ command, args })
        return Promise.resolve(null)
      },
    })

    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    )

    await waitFor(() =>
      expect(calls).toContainEqual({
        command: 'set_window_appearance',
        args: { theme: null, translucent: false },
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Set dark' }))
    expect(localStorage.getItem('appearance.theme')).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)

    await waitFor(() =>
      expect(calls).toContainEqual({
        command: 'set_window_appearance',
        args: { theme: 'dark', translucent: false },
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Enable translucent' }))
    expect(localStorage.getItem('appearance.translucent')).toBe('true')
    expect(document.documentElement.dataset['translucent']).toBe('true')

    await waitFor(() =>
      expect(calls).toContainEqual({
        command: 'set_window_appearance',
        args: { theme: 'dark', translucent: true },
      }),
    )
  })

  it('absorbs bridge rejections cleanly without crashing', async () => {
    setBridge({
      invoke: () => Promise.reject(new Error('window appearance unavailable')),
    })

    render(
      <ThemeProvider>
        <ThemeHarness />
      </ThemeProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Enable translucent' }))
    expect(document.documentElement.dataset['translucent']).toBe('true')
  })
})

describe('installNativeChromeBehaviors', () => {
  afterEach(() => {
    cleanup()
    delete document.documentElement.dataset['windowFocused']
    vi.restoreAllMocks()
  })

  it('tracks window focus and blur in data-window-focused', () => {
    const dispose = installNativeChromeBehaviors({ suppressChromeContextMenu: false })

    expect(document.documentElement.dataset['windowFocused']).toBe(String(document.hasFocus()))

    fireEvent.blur(window)
    expect(document.documentElement.dataset['windowFocused']).toBe('false')

    fireEvent.focus(window)
    expect(document.documentElement.dataset['windowFocused']).toBe('true')

    dispose()
    fireEvent.blur(window)
    expect(document.documentElement.dataset['windowFocused']).toBe('true')
  })

  it('suppresses contextmenu on chrome while preserving inputs and active text selections', () => {
    const dispose = installNativeChromeBehaviors({ suppressChromeContextMenu: true })

    render(
      <div>
        <aside>
          <button type="button">Sidebar item</button>
        </aside>
        <input aria-label="Search field" />
        <textarea aria-label="Notes field" />
        <div contentEditable suppressContentEditableWarning data-testid="editable">
          <span>Editable content</span>
        </div>
        <p data-testid="prose">Readable paragraph</p>
      </div>,
    )

    const chromeEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByRole('button', { name: 'Sidebar item' }).dispatchEvent(chromeEvent)
    expect(chromeEvent.defaultPrevented).toBe(true)

    const inputEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByLabelText('Search field').dispatchEvent(inputEvent)
    expect(inputEvent.defaultPrevented).toBe(false)

    const textareaEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByLabelText('Notes field').dispatchEvent(textareaEvent)
    expect(textareaEvent.defaultPrevented).toBe(false)

    const editableEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByText('Editable content').dispatchEvent(editableEvent)
    expect(editableEvent.defaultPrevented).toBe(false)

    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'selected words',
    } as Selection)
    const selectionEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByTestId('prose').dispatchEvent(selectionEvent)
    expect(selectionEvent.defaultPrevented).toBe(false)

    dispose()
  })
})
