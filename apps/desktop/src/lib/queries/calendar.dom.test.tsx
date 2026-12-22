// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CalendarSettings, DatabaseIdentity } from '@local-brain/core'
import { CALENDAR_SETTINGS_KEY, useSetCalendarSettings } from './calendar'

const core = vi.hoisted(() => ({
  activeDatabaseIdentity: vi.fn<() => Promise<DatabaseIdentity>>(),
  setCalendarSettings: vi.fn<() => Promise<CalendarSettings>>(),
}))

vi.mock('@local-brain/core', async (importActual) => ({
  ...(await importActual<typeof import('@local-brain/core')>()),
  activeDatabaseIdentity: core.activeDatabaseIdentity,
  setCalendarSettings: core.setCalendarSettings,
}))

const captured: DatabaseIdentity = { databasePath: '/a/brain.sqlite', generation: 1 }
const previous: CalendarSettings = {
  enabled: false,
  selectedCalendarIds: null,
  archivePastEvents: true,
}
const saved: CalendarSettings = {
  enabled: true,
  selectedCalendarIds: ['home'],
  archivePastEvents: true,
}

/** Run one settings write; `settle` decides the write's outcome after the optimistic update. */
async function runWrite(settle: () => Promise<CalendarSettings>): Promise<CalendarSettings | undefined> {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  client.setQueryData(CALENDAR_SETTINGS_KEY, previous)
  core.setCalendarSettings.mockImplementation(settle)
  const { result } = renderHook(() => useSetCalendarSettings(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  })
  await act(async () => {
    await result.current.mutateAsync({ enabled: true }).catch(() => undefined)
  })
  return client.getQueryData<CalendarSettings>(CALENDAR_SETTINGS_KEY)
}

const optimistic: CalendarSettings = { ...previous, enabled: true }

describe('useSetCalendarSettings brain identity guard', () => {
  beforeEach(() => {
    core.activeDatabaseIdentity.mockReset().mockResolvedValue(captured)
  })

  it('caches the saved settings and rolls back a failed write in the same brain', async () => {
    expect(await runWrite(() => Promise.resolve(saved))).toEqual(saved)
    expect(await runWrite(() => Promise.reject(new Error('disk full')))).toEqual(previous)
  })

  it.each<[string, () => Promise<DatabaseIdentity>]>([
    ['the path changed', () => Promise.resolve({ ...captured, databasePath: '/b/brain.sqlite' })],
    ['the same path was reopened', () => Promise.resolve({ ...captured, generation: 2 })],
    ['the identity cannot be read', () => Promise.reject(new Error('no brain'))],
  ])('writes nothing back to the cache when %s', async (_label, identityAfterWrite) => {
    const switchBrain = (): void => {
      core.activeDatabaseIdentity.mockImplementation(identityAfterWrite)
    }
    expect(
      await runWrite(() => {
        switchBrain()
        return Promise.resolve(saved)
      }),
    ).toEqual(optimistic)

    core.activeDatabaseIdentity.mockResolvedValue(captured)
    expect(
      await runWrite(() => {
        switchBrain()
        return Promise.reject(new Error('disk full'))
      }),
    ).toEqual(optimistic)
  })
})
