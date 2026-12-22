// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { McpSetupBox } from './mcp-setup-box'

const writeText = vi.fn<(text: string) => Promise<void>>()

beforeEach(() => {
  vi.useFakeTimers()
  writeText.mockReset()
  writeText.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})

afterEach(() => {
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, 'clipboard')
})

async function copy(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Cop(y|ied)$/ }))
  })
}

describe('McpSetupBox', () => {
  it('confirms a copy for 1.5 seconds and restarts the window on another copy', async () => {
    render(<McpSetupBox compact />)
    await copy()
    expect(screen.getByText('Copied')).toBeDefined()

    act(() => vi.advanceTimersByTime(1000))
    await copy()
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByText('Copied')).toBeDefined()
    act(() => vi.advanceTimersByTime(500))
    expect(screen.queryByText('Copied')).toBeNull()
  })

  it('explains a failed copy and clears both messages when the client changes', async () => {
    render(<McpSetupBox compact />)
    await copy()
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    expect(screen.queryByText('Copied')).toBeNull()

    writeText.mockRejectedValueOnce(new Error('denied'))
    await copy()
    expect(screen.getByRole('alert').textContent).toBe(
      'Could not copy automatically — select and copy the command above.',
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
