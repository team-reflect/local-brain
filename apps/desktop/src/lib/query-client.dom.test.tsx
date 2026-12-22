// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MutationObserver, onlineManager } from '@tanstack/react-query'
import { queryClient } from './query-client'

describe('shared query client', () => {
  afterEach(() => {
    onlineManager.setOnline(true)
    queryClient.clear()
  })

  it('keeps reading and writing the local brain while the machine is offline', async () => {
    onlineManager.setOnline(false)
    const read = vi.fn(() => Promise.resolve('row'))
    const write = vi.fn(() => Promise.resolve('saved'))

    // Paused work never settles, so don't await it: only check that it ran.
    void queryClient.fetchQuery({ queryKey: ['offline-read'], queryFn: read })
    void new MutationObserver(queryClient, { mutationFn: write }).mutate()

    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledOnce()
      expect(write).toHaveBeenCalledOnce()
    })
  })
})
