// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import type { CliAiDetection } from '@local-brain/core'
import { FirstRun } from './first-run'
import { installFakeBridge, renderWithProviders } from '../test/utils'

function makeDetection(claudeReady = false): CliAiDetection {
  return {
    claude: {
      id: 'claude',
      installed: claudeReady,
      authenticated: claudeReady,
      available: claudeReady,
      binaryPath: claudeReady ? '/opt/homebrew/bin/claude' : null,
      version: claudeReady ? 'claude 2.1.0' : null,
      authSummary: claudeReady ? 'Claude Max (claude.ai)' : null,
      detail: claudeReady ? null : 'Install Claude Code CLI and run `claude auth login`.',
    },
    codex: {
      id: 'codex',
      installed: false,
      authenticated: false,
      available: false,
      binaryPath: null,
      version: null,
      authSummary: null,
      detail: 'Install Codex CLI and run `codex login`.',
    },
  }
}

function installFirstRunBridge(claudeReady = false): void {
  installFakeBridge({
    queryRows: [],
    respond: (command) => {
      if (command === 'cli_ai_detect') return makeDetection(claudeReady)
      return undefined
    },
  })
}

// Completion is install-scoped (localStorage), not per-brain. jsdom's default
// opaque origin has no localStorage, so back it with an in-memory stub that
// survives across renders the way the real webview store survives brain swaps.
const store = new Map<string, string>()

describe('FirstRun onboarding', () => {
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    store.clear()
  })

  it('shows the welcome on a fresh install (no completed flag)', async () => {
    installFirstRunBridge(false)
    renderWithProviders(<FirstRun />)
    await waitFor(() => expect(screen.getByText('Welcome to Local Brain')).toBeDefined())
    expect(screen.getByText('Local AI CLI (optional)')).toBeDefined()
    expect(
      await screen.findByText(
        'Install and sign in to Claude CLI or Codex CLI to enable Chat and Daily Brief.',
      ),
    ).toBeDefined()
    expect(screen.getByRole('button', { name: 'AI settings' })).toBeDefined()
    expect(screen.getByText('Get started')).toBeDefined()
  })

  it('shows detected Claude CLI readiness in first-run onboarding', async () => {
    installFirstRunBridge(true)
    renderWithProviders(<FirstRun />)
    await waitFor(() => expect(screen.getByText('Welcome to Local Brain')).toBeDefined())
    expect(await screen.findByText('Claude CLI detected and ready.')).toBeDefined()
  })

  it('exposes an accessible dialog whose title names the onboarding', async () => {
    installFirstRunBridge()
    renderWithProviders(<FirstRun />)
    // Radix Dialog renders role="dialog" with the title wired as its accessible
    // name, so screen readers announce the gate rather than the bare panel.
    const dialog = await screen.findByRole('dialog')
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Welcome to Local Brain' })).toBeDefined()
  })

  it('aria-describedby on the dialog points to an element that exists in the DOM', async () => {
    installFirstRunBridge()
    renderWithProviders(<FirstRun />)
    const dialog = await screen.findByRole('dialog')
    const descId = dialog.getAttribute('aria-describedby')
    expect(descId).toBeTruthy()
    // If this is null the idref is dangling — Radix wiring broke or a manual id was wrong.
    expect(document.getElementById(descId!)).not.toBeNull()
  })

  it('does not dismiss on Escape (blocking gate, no completion)', async () => {
    installFirstRunBridge()
    renderWithProviders(<FirstRun />)
    const dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' })
    // Give Radix a tick to (not) close, then confirm it is still mounted.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.getByRole('dialog')).toBeDefined()
    expect(screen.getByText('Welcome to Local Brain')).toBeDefined()
  })

  it('closes via the completion mutation when "Get started" is clicked', async () => {
    installFirstRunBridge()
    renderWithProviders(<FirstRun />)
    await waitFor(() => expect(screen.getByText('Welcome to Local Brain')).toBeDefined())
    // Completion flips the install-scoped flag; the gate then unmounts itself.
    fireEvent.click(screen.getByText('Get started'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByText('Welcome to Local Brain')).toBeNull()
  })

  it('stays hidden once first run is completed (install-scoped flag)', async () => {
    store.set('firstRun.completed', 'true')
    installFirstRunBridge()
    renderWithProviders(<FirstRun />)
    // Give the query a tick; the overlay must not appear.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByText('Welcome to Local Brain')).toBeNull()
  })

  it('does not reappear for a different brain after being dismissed', async () => {
    // Regression: completion lived in the per-brain settings DB, so a new/other
    // brain (with no row) re-showed onboarding. The flag is now install-scoped,
    // so dismissing it on one brain must keep it hidden on any other brain.
    installFirstRunBridge() // any brain DB: no settings row
    const first = renderWithProviders(<FirstRun />)
    await waitFor(() => expect(screen.getByText('Welcome to Local Brain')).toBeDefined())
    fireEvent.click(screen.getByText('Get started'))
    await waitFor(() => expect(screen.queryByText('Welcome to Local Brain')).toBeNull())
    first.unmount()

    // Switch to a different brain: remount against a fresh DB with no row.
    installFirstRunBridge()
    renderWithProviders(<FirstRun />)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(screen.queryByText('Welcome to Local Brain')).toBeNull()
  })
})
