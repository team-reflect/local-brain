// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { BrainChooser } from './brain-chooser'
import { installFakeBridge, renderWithProviders } from '../test/utils'

describe('BrainChooser', () => {
  it('offers the default folder on first launch and recovers from a folder conflict', async () => {
    const requests: Record<string, unknown>[] = []
    installFakeBridge({
      respond: (command, args) => {
        if (command === 'list_brains') return []
        if (command === 'setup_environment') return { home: '/test', antigravityInstalled: false }
        if (command === 'create_brain') {
          requests.push(args)
          return Promise.reject(new Error('Choose an empty folder.'))
        }
        return undefined
      },
    })
    renderWithProviders(<BrainChooser />)
    expect(await screen.findByText('~/Brains/Personal')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Create my brain' }))
    await waitFor(() =>
      expect(requests).toEqual([{ rootPath: '/test/Brains/Personal', name: 'Personal' }]),
    )
    expect((await screen.findByRole('alert')).textContent).toContain('Choose an empty folder.')
    expect(screen.getByRole('button', { name: 'Change' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Open an existing brain' })).toBeDefined()
  })

  it('shows a startup database load error', async () => {
    installFakeBridge({
      respond: (command) => {
        if (command === 'list_brains') return []
        return undefined
      },
    })

    renderWithProviders(
      <BrainChooser errorMessage="Could not open the remembered brain: database disk image is malformed" />,
    )

    expect((await screen.findByRole('alert')).textContent).toContain(
      'database disk image is malformed',
    )
  })
})
