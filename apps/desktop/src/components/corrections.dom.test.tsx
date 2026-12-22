// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { Citation, LinkedRecord, LinkedTask, Memory } from '@local-brain/core'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { useUnlinkFrom } from '../lib/queries'
import { CitationList } from './citation-list'
import { DossierTasksSection } from './detail'
import { LinkedRecords } from './linked-records'
import { MemoryList } from './memory-list'
import { installFakeBridge, renderWithProviders } from '../test/utils'

const LOCKED = { kind: 'io', message: 'database is locked' }

function PersonLinks({
  records,
  tasks = [],
}: {
  records: LinkedRecord[]
  tasks?: LinkedTask[]
}): ReactNode {
  const onUnlink = useUnlinkFrom({ kind: 'person', id: 'p1' })
  return (
    <>
      <LinkedRecords title="Linked" records={records} onUnlink={onUnlink} />
      <DossierTasksSection tasks={tasks} onUnlink={onUnlink} />
    </>
  )
}

describe('correction affordances (Plan 05b)', () => {
  it('LinkedRecords shows an Unlink control only when onUnlink is given', () => {
    const records: LinkedRecord[] = [{ kind: 'project', id: 'pr1', title: 'Apollo', subtitle: null }]

    const { unmount } = renderWithProviders(<LinkedRecords title="Projects" records={records} />)
    expect(screen.queryByRole('button', { name: /Unlink Apollo/ })).toBeNull()
    unmount()

    const onUnlink = vi.fn()
    renderWithProviders(<LinkedRecords title="Projects" records={records} onUnlink={onUnlink} />)
    const unlink = screen.getByRole('button', { name: /Unlink Apollo/ })
    fireEvent.click(unlink)
    expect(onUnlink).toHaveBeenCalledWith(records[0])
  })

  it('unlinks one role when an organization is listed once per role', async () => {
    const writes: string[] = []
    installFakeBridge({
      query: (sql) => {
        if (sql.includes('from "affiliations"')) {
          return [
            { id: 'aff-cto', organization_id: 'o1', title: 'CTO', is_current: 1 },
            { id: 'aff-eng', organization_id: 'o1', title: 'Engineer', is_current: 0 },
          ]
        }
        return sql.includes('from "people"') ? [{ full_name: 'Ada' }] : []
      },
      respond: (command, args) => {
        if (command === 'db_execute' && String(args['sql']).includes('"affiliations"')) {
          writes.push(JSON.stringify(args['params']))
        }
        return undefined
      },
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const role = { kind: 'organization', id: 'o1', title: 'Acme' } as const
    renderWithProviders(
      <PersonLinks
        records={[
          { ...role, subtitle: 'CTO', affiliationId: 'aff-cto' },
          { ...role, subtitle: 'Engineer', affiliationId: 'aff-eng' },
        ]}
      />,
    )
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()

    fireEvent.click(screen.getAllByRole('button', { name: 'Unlink Acme' })[1]!)
    await waitFor(() => expect(writes).toEqual(['["aff-eng"]']))
  })

  it('reports a failed unlink beside the list and clears it on the next success', async () => {
    let locked = true
    installFakeBridge({
      respond: (command) =>
        command === 'db_execute' && locked ? Promise.reject(LOCKED) : undefined,
    })
    renderWithProviders(
      <PersonLinks
        records={[{ kind: 'project', id: 'pr1', title: 'Apollo', subtitle: null }]}
        tasks={[
          {
            kind: 'task',
            id: 't1',
            title: 'Send deck',
            subtitle: 'open',
            status: 'open',
            dueAt: null,
            scheduledFor: null,
            priority: null,
          },
        ]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Unlink Apollo' }))
    expect((await screen.findByRole('alert')).textContent).toBe('database is locked')
    locked = false
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Apollo' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    locked = true
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Send deck' }))
    expect((await screen.findByRole('alert')).textContent).toBe('database is locked')
  })

  it.each(['default', 'card'] as const)('reports a failed memory correction (%s)', async (variant) => {
    installFakeBridge({
      respond: (command) => (command === 'db_execute' ? Promise.reject(LOCKED) : undefined),
    })
    const memory: Memory = {
      id: 'm1',
      kind: 'fact',
      claim: 'Ada likes tea',
      confidence: null,
      validFrom: null,
      validTo: null,
      promotedFromFactId: null,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      archivedAt: null,
    }
    renderWithProviders(
      <MemoryList records={[memory]} recordType="person" recordId="p1" variant={variant} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    expect((await screen.findByRole('alert')).textContent).toBe('database is locked')
  })

  it('CitationList shows a Remove control that reports the citation', () => {
    const citations: Citation[] = [
      {
        id: 'e1',
        note: null,
        quote: 'Alex owns the proposal.',
        sourceType: 'interaction',
        sourceId: 'i1',
        sourceTitle: 'Kickoff',
      },
    ]
    const onRemove = vi.fn()
    renderWithProviders(<CitationList citations={citations} onRemove={onRemove} />)
    fireEvent.click(screen.getByRole('button', { name: /Remove citation/ }))
    expect(onRemove).toHaveBeenCalledWith(citations[0])
  })
})
