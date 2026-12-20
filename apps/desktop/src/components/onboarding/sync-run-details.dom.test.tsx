// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { SyncRunReport } from '@local-brain/core'
import { SyncRunDetails } from './sync-run-details'

const report: SyncRunReport = {
  version: 1,
  brainRoot: '/test',
  finishedAt: '2024-08-10T07:52:00Z',
  nextRunAt: null,
  status: 'complete',
  taskAudit: true,
  briefReadBack: false,
  sources: [{ name: 'Messages', status: 'blocked', detail: 'Check access' }],
}

describe('daily report', () => {
  it('exposes blocked sources and incomplete checks inside an accessible dialog', () => {
    render(<SyncRunDetails report={report} />)
    fireEvent.click(screen.getByRole('button', { name: /Partial daily sync/ }))
    expect(screen.getByRole('dialog', { name: 'Partial daily sync' })).toBeDefined()
    expect(screen.getByText('Messages · blocked')).toBeDefined()
    expect(screen.getByText(/Brief unverified/)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('announces a failed refresh separately and keeps the last report available', () => {
    const view = render(<SyncRunDetails report={report} />)
    const button = screen.getByRole('button', { name: /Partial daily sync/ })
    expect(button.closest('[aria-live]')).toBeNull()
    view.rerender(<SyncRunDetails report={report} isError />)
    const error = screen.getByText('Couldn’t read the latest sync report.')
    expect(error.closest('[aria-live="polite"]')?.textContent).toContain('Partial daily sync')
    fireEvent.click(button)
    const dialog = screen.getByRole('dialog', { name: 'Partial daily sync' })
    expect(dialog.closest('[aria-live]')).toBeNull()
    view.rerender(<SyncRunDetails report={report} />)
    expect(screen.queryByText('Couldn’t read the latest sync report.')).toBeNull()
    expect(screen.getByRole('dialog')).toBe(dialog)
  })

  it('describes overdue evidence without assuming that a task failed', () => {
    render(<SyncRunDetails report={{ ...report, nextRunAt: '2024-08-11T07:45:00Z' }} />)
    fireEvent.click(screen.getByRole('button', { name: /Daily report overdue/ }))
    expect(screen.getByText(/last reported results/)).toBeDefined()
    expect(screen.queryByText('Daily sync failed')).toBeNull()
  })
})
