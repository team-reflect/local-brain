// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { installFakeBridge, renderWithProviders } from '../../test/utils'
import { useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '../../lib/queries/keys'
import { OnboardingModalProvider, useOnboardingModal } from '../../providers/onboarding-modal'
import { useRouter } from '../../routing/router'
import { TodaySurface } from './today-surface'
import { FirstTask } from './first-task'

function SimulateImport(): React.ReactNode {
  const client = useQueryClient()
  const { paneScroll } = useRouter()
  const { updateDraft } = useOnboardingModal()
  return (
    <>
      <button onClick={() => updateDraft({ skipped: true })}>Start empty</button>
      <button
        onClick={() => {
          paneScroll.set('brief', 160)
          paneScroll.set('actions', 245)
          client.setQueryData(queryKeys.projects(), [{ id: 'p', name: 'New' }])
        }}
      >
        Import project
      </button>
    </>
  )
}

describe('empty Today', () => {
  it('keeps the task being written when an import fills the dashboard', async () => {
    installFakeBridge()
    renderWithProviders(
      <OnboardingModalProvider>
        <SimulateImport />
        <TodaySurface />
      </OnboardingModalProvider>,
    )
    fireEvent.click(screen.getByText('Start empty'))
    fireEvent.click(await screen.findByText('Add your first task'))
    const dialog = await screen.findByRole('dialog', { name: 'New task' })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Call Maya' } })
    fireEvent.click(screen.getByText('Import project'))
    expect((await screen.findByLabelText('Action rail')).scrollTop).toBe(245)
    expect(screen.getByLabelText('Brief and schedule').scrollTop).toBe(160)
    expect(screen.getByRole('dialog', { name: 'New task' })).toBe(dialog)
    expect(screen.getByDisplayValue('Call Maya')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('Add your first task')).toBeNull()
  })

  it('keeps the example in memory and only requests creation for real tasks', () => {
    const calls: string[] = []
    installFakeBridge({
      respond: (command) => {
        calls.push(command)
      },
    })
    const created = vi.fn()
    renderWithProviders(<FirstTask onCreate={created} />)
    fireEvent.click(screen.getByText('Explore a sample brain'))
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByText(/The print proof is approved/)).toBeDefined()
    fireEvent.click(screen.getByText('Back to Today'))
    expect(calls.filter((command) => command !== 'set_window_appearance')).toEqual([])
    expect(created).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Add your first task'))
    expect(created).toHaveBeenCalledOnce()
  })
})
