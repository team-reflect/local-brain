// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { Memory } from '@local-brain/core'
import { MemoryList } from './memory-list'

const { archive, unlink } = vi.hoisted(() => ({ archive: vi.fn(), unlink: vi.fn() }))

vi.mock('../lib/queries', () => ({
  useArchiveMemory: () => ({ mutate: archive }),
  useUnlinkMemory: () => ({ mutate: unlink }),
  useRemoveEvidenceRef: () => ({ mutate: vi.fn() }),
  useCitationsForSubject: () => ({ data: undefined }),
}))

const memory = {
  id: 'memory-1',
  claim: 'Prefers morning calls',
  kind: 'follow-up_note',
  confidence: 0.82,
} as Memory

beforeEach(() => {
  archive.mockClear()
  unlink.mockClear()
})

describe('MemoryList', () => {
  it.each(['default', 'card'] as const)('corrects a claim in place in the %s variant', (variant) => {
    render(
      <MemoryList records={[memory]} recordType="person" recordId="person-1" variant={variant} />,
    )
    expect(screen.getByText('Follow Up Note')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }))
    expect(unlink).toHaveBeenCalledWith({
      memoryId: 'memory-1',
      recordType: 'person',
      recordId: 'person-1',
    })
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    expect(archive).toHaveBeenCalledWith('memory-1')
  })

  it('offers no corrections without a record to correct', () => {
    render(<MemoryList records={[memory]} />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
