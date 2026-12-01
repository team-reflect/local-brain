// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { ChatCopyButton } from './chat-copy-button'

describe('ChatCopyButton', () => {
  const writeText = vi.fn<(text: string) => Promise<void>>()

  beforeEach(() => {
    vi.useFakeTimers()
    writeText.mockReset()
    writeText.mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('copies text to clipboard and reverts the check state after 1400ms', async () => {
    render(<ChatCopyButton text="**Hello** world" />)

    const button = screen.getByRole('button', { name: 'Copy reply' })
    expect(button.getAttribute('title')).toBe('Copy reply')
    expect(button.getAttribute('data-copied')).toBeNull()

    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledWith('**Hello** world')
    expect(button.getAttribute('title')).toBe('Copied')
    expect(button.getAttribute('data-copied')).toBe('true')

    act(() => {
      vi.advanceTimersByTime(1399)
    })
    expect(button.getAttribute('data-copied')).toBe('true')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(button.getAttribute('data-copied')).toBeNull()
    expect(button.getAttribute('title')).toBe('Copy reply')
  })

  it('resets the copied state immediately when text changes', async () => {
    const { rerender } = render(<ChatCopyButton text="First reply" />)
    const button = screen.getByRole('button', { name: 'Copy reply' })

    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })
    expect(button.getAttribute('data-copied')).toBe('true')

    rerender(<ChatCopyButton text="Second reply" />)
    expect(button.getAttribute('data-copied')).toBeNull()
    expect(button.getAttribute('title')).toBe('Copy reply')
  })

  it('stays idle when clipboard write rejects', async () => {
    writeText.mockRejectedValueOnce(new Error('Permission denied'))
    render(<ChatCopyButton text="Reply" />)
    const button = screen.getByRole('button', { name: 'Copy reply' })

    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
    })

    expect(button.getAttribute('data-copied')).toBeNull()
    expect(button.getAttribute('title')).toBe('Copy reply')
  })
})
