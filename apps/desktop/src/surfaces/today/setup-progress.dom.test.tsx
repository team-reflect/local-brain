// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { newDraft, type SetupDraft } from '../../lib/setup-draft'
import { installFakeBridge, renderWithProviders } from '../../test/utils'
import { SetupProgress } from './setup-progress'

const brain = {
  name: 'Test',
  rootPath: '/test',
  databasePath: '/test/brain.sqlite',
  assetsPath: '/test/assets',
  createdMs: 1,
  lastOpenedMs: 2,
  isActive: true,
  schemaVersion: 1,
}
const draft: SetupDraft = {
  ...newDraft(),
  agent: 'antigravity',
  sources: ['gmail'],
  copiedAt: '2026-01-01T00:00:00.000Z',
}

describe('setup progress', () => {
  it('offers retry on read failure, then announces a successful empty check', async () => {
    const query = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue([])
    installFakeBridge({
      respond: (command) => (command === 'active_brain' ? brain : undefined),
      query: (sql) => (sql.includes('from "sources"') ? query() : []),
    })
    renderWithProviders(<SetupProgress root="/test" draft={draft} dismiss={vi.fn()} />)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByRole('status').textContent).toContain('Couldn’t check for new records.')
    expect(screen.queryByText(/Waiting for Antigravity/)).toBeNull()
    expect(screen.queryByText(/0 of 1/)).toBeNull()
    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('0 of 1'))
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByText('No daily run verified yet.').closest('[aria-live="polite"]')).toBeTruthy()
  })

  it('does not query imported records for an existing scheduled task', async () => {
    const query = vi.fn().mockRejectedValue(new Error('Unexpected query'))
    installFakeBridge({
      respond: (command) => (command === 'active_brain' ? brain : undefined),
      query: (sql) => (sql.includes('from "sources"') ? query() : []),
    })
    renderWithProviders(
      <SetupProgress
        root="/test"
        draft={{ ...draft, existing: true, matched: true, copiedAt: null }}
        dismiss={vi.fn()}
      />,
    )
    await screen.findByText('Managed by your Antigravity task')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(query).not.toHaveBeenCalled()
  })
})
