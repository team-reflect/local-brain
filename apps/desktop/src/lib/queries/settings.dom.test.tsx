// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setBridge } from '@local-brain/core'
import { installFakeBridge } from '../../test/utils'
import { queryKeys } from './keys'
import {
  useCompleteFirstRun,
  useFirstRun,
  useInstallCli,
  useInstallSkill,
  useUninstallCli,
  useUninstallSkill,
} from './settings'

function setup(): { client: QueryClient; wrapper: (props: { children: ReactNode }) => ReactNode } {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  })
  return {
    client,
    wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
  }
}

afterEach(() => {
  setBridge(null)
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('CLI and skill installers', () => {
  it.each([
    ['install the CLI', useInstallCli, queryKeys.cliStatus(), 'current'],
    ['uninstall the CLI', useUninstallCli, queryKeys.cliStatus(), 'missing'],
    ['install skills', useInstallSkill, queryKeys.skillStatus(), 'current'],
    ['uninstall skills', useUninstallSkill, queryKeys.skillStatus(), 'missing'],
  ] as const)('%s: caches the returned status without refetching or re-indexing', async (_label, useHook, key, installState) => {
    installFakeBridge()
    const { client, wrapper } = setup()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { result } = renderHook(() => useHook(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync()
    })

    expect(client.getQueryData(key)).toMatchObject({ installState })
    expect(invalidate).not.toHaveBeenCalled()
    expect(client.getMutationCache().getAll()[0]?.options.meta).toEqual({ affectsChunks: false })
  })
})

describe('first-run flag', () => {
  it('persists completion', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => ({ run: useFirstRun(), complete: useCompleteFirstRun() }), {
      wrapper,
    })
    await vi.waitFor(() => expect(result.current.run.data).toBe(false))
    await act(async () => {
      await result.current.complete.mutateAsync()
    })
    expect(localStorage.getItem('firstRun.completed')).toBe('true')
    await vi.waitFor(() => expect(result.current.run.data).toBe(true))
  })

  it('shows onboarding again when storage is locked down', async () => {
    const locked = (): never => {
      throw new Error('denied')
    }
    vi.stubGlobal('localStorage', { getItem: locked, setItem: locked, clear: () => undefined })
    const { wrapper } = setup()
    const { result } = renderHook(() => ({ run: useFirstRun(), complete: useCompleteFirstRun() }), {
      wrapper,
    })
    await act(async () => {
      await result.current.complete.mutateAsync()
    })
    await vi.waitFor(() => expect(result.current.run.data).toBe(false))
  })
})
