// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { installFakeBridge, renderWithProviders } from '../../test/utils'
import { FirstTask } from './first-task'

describe('empty Today', () => {
  it('keeps the example in memory and uses the regular dialog for real tasks', async () => {
    const calls: string[] = []
    installFakeBridge({
      respond: (command) => {
        calls.push(command)
      },
    })
    const created = vi.fn()
    renderWithProviders(<FirstTask onCreated={created} />)
    fireEvent.click(screen.getByText('Explore a sample brain'))
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByText(/The print proof is approved/)).toBeDefined()
    fireEvent.click(screen.getByText('Back to Today'))
    expect(calls.filter((command) => command !== 'set_window_appearance')).toEqual([])
    expect(created).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Add your first task'))
    expect(await screen.findByRole('dialog', { name: 'New task' })).toBeDefined()
  })
})
