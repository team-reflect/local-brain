// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'

// Mock the native dialog wrapper so the test never reaches the Tauri plugin
// (which would call into native code). "Browse…" should populate the folder.
// `vi.hoisted` keeps the spies usable inside the hoisted `vi.mock` factory.
const { pickBrainToCreate, pickBrainToOpen } = vi.hoisted(() => ({
  pickBrainToCreate: vi.fn<() => Promise<string | null>>(),
  pickBrainToOpen: vi.fn<() => Promise<string | null>>(),
}))
vi.mock('../lib/native-dialog', () => ({ pickBrainToCreate, pickBrainToOpen }))

import { BrainDialog } from './brain-dialog'
import { installFakeBridge, renderWithProviders } from '../test/utils'

const NEW_BRAIN = {
  rootPath: '/data/New',
  databasePath: '/data/New/brain.sqlite',
  assetsPath: '/data/New/assets',
  name: 'New',
  color: 'indigo',
  createdMs: 1,
  lastOpenedMs: 1,
  isActive: true,
  schemaVersion: 2,
}

describe('BrainDialog native picker', () => {
  beforeEach(() => {
    pickBrainToCreate.mockReset()
    pickBrainToOpen.mockReset()
  })

  it('fills the path from the native folder dialog and creates the brain', async () => {
    const captured: { command: string; args: Record<string, unknown> }[] = []
    installFakeBridge({
      respond: (command, args) => {
        captured.push({ command, args })
        return command === 'create_brain' ? NEW_BRAIN : undefined
      },
    })
    pickBrainToCreate.mockResolvedValue('/Users/me/Work')

    renderWithProviders(<BrainDialog open mode="create" onClose={() => {}} />)

    // Browsing runs the native folder dialog and writes its result into the field.
    fireEvent.click(screen.getByRole('button', { name: 'Browse…' }))
    await waitFor(() =>
      expect((screen.getByDisplayValue('/Users/me/Work') as HTMLInputElement).value).toBe(
        '/Users/me/Work',
      ),
    )

    // Creating then sends the chosen root path to Rust.
    fireEvent.click(screen.getByRole('button', { name: 'Create brain' }))
    await waitFor(() =>
      expect(
        captured.some(
          (call) =>
            call.command === 'create_brain' && call.args['rootPath'] === '/Users/me/Work',
        ),
      ).toBe(true),
    )
  })

  it('uses the open folder dialog in open mode', async () => {
    installFakeBridge({})
    pickBrainToOpen.mockResolvedValue('/Users/me/Existing')

    renderWithProviders(<BrainDialog open mode="open" onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Browse…' }))
    await waitFor(() => expect(pickBrainToOpen).toHaveBeenCalled())
    expect(pickBrainToCreate).not.toHaveBeenCalled()
  })
})

describe('BrainDialog while a brain is being created', () => {
  it('submits once and cannot be dismissed until the switch settles', async () => {
    let finish: (brain: typeof NEW_BRAIN) => void = () => {}
    let creates = 0
    installFakeBridge({
      respond: (command) => {
        if (command !== 'create_brain') return undefined
        creates += 1
        return new Promise((resolve) => {
          finish = resolve
        })
      },
    })
    const onClose = vi.fn()
    renderWithProviders(<BrainDialog open mode="create" onClose={onClose} />)

    const path = screen.getByLabelText(/Brain folder/)
    fireEvent.change(path, { target: { value: '/data/New' } })
    fireEvent.keyDown(path, { key: 'Enter' })
    fireEvent.keyDown(path, { key: 'Enter' })

    const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    await waitFor(() => expect(cancel.disabled).toBe(true))
    fireEvent.keyDown(path, { key: 'Enter' })
    fireEvent.keyDown(path, { key: 'Escape' })
    expect(creates).toBe(1)
    expect(onClose).not.toHaveBeenCalled()

    finish(NEW_BRAIN)
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('can be retried or cancelled after a failure', async () => {
    installFakeBridge({
      respond: (command) =>
        command === 'create_brain'
          ? Promise.reject({ kind: 'parse', message: 'That folder already contains files.' })
          : undefined,
    })
    const onClose = vi.fn()
    renderWithProviders(<BrainDialog open mode="create" onClose={onClose} />)

    fireEvent.change(screen.getByLabelText(/Brain folder/), { target: { value: '/data/New' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create brain' }))

    expect((await screen.findByRole('alert')).textContent).toBe('That folder already contains files.')
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Create brain' }) as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
