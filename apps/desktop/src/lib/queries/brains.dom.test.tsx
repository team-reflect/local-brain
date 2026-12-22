// @vitest-environment jsdom
import type { ReactElement, ReactNode } from 'react'
import { beforeEach, describe, expect, it } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook } from '@testing-library/react'
import { newDraft, readDraft, saveDraft } from '../setup-draft'
import { queryKeys } from './keys'
import { installFakeBridge } from '../../test/utils'
import { ACTIVE_BRAIN_KEY, BRAINS_KEY, useCreateBrain, useOpenBrain } from './brains'

const ACTIVE = {
  rootPath: '/data/My brain',
  databasePath: '/data/My brain/brain.sqlite',
  assetsPath: '/data/My brain/assets',
  name: 'My brain',
  color: 'indigo',
  createdMs: 1,
  lastOpenedMs: 2,
  isActive: true,
  schemaVersion: 2,
}
const WORK = {
  rootPath: '/data/Work',
  databasePath: '/data/Work/brain.sqlite',
  assetsPath: '/data/Work/assets',
  name: 'Work',
  color: 'teal',
  createdMs: 1,
  lastOpenedMs: 3,
  isActive: true,
  schemaVersion: 2,
}

/**
 * Bridge that mirrors the real connection swap: `open_brain`/`create_brain`
 * make a brain active and `active_brain` reports whatever is currently active.
 */
function installSwitchableBridge(): void {
  let current = ACTIVE
  installFakeBridge({
    respond: (command) => {
      switch (command) {
        case 'active_brain':
          return current
        case 'open_brain':
        case 'create_brain':
          current = WORK
          return WORK
        default:
          return undefined
      }
    },
  })
}

function withClient(client: QueryClient) {
  return ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
}

describe('brain switch cache seeding', () => {
  it('seeds active-brain with the opened brain before any refetch', async () => {
    installSwitchableBridge()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    // Prime the stale cache the app would be holding for the previous brain.
    client.setQueryData(ACTIVE_BRAIN_KEY, ACTIVE)

    const { result } = renderHook(() => useOpenBrain(), { wrapper: withClient(client) })
    await result.current.mutateAsync(WORK.rootPath)

    // Synchronously after the mutation resolves (before invalidation refetches),
    // the cache already points at the new brain so App re-keys immediately.
    expect(client.getQueryData(ACTIVE_BRAIN_KEY)).toEqual(WORK)
  })

  it('seeds active-brain with the created brain before any refetch', async () => {
    installSwitchableBridge()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    client.setQueryData(ACTIVE_BRAIN_KEY, ACTIVE)

    client.setQueryData(queryKeys.firstRun(), true)
    saveDraft(WORK.rootPath, { ...newDraft(), step: 4, agent: 'codex', sources: ['gmail'] })
    const { result } = renderHook(() => useCreateBrain(), { wrapper: withClient(client) })
    await result.current.mutateAsync({ rootPath: WORK.rootPath, name: WORK.name })

    expect(client.getQueryData(queryKeys.firstRun())).toBe(false)
    expect(readDraft(WORK.rootPath)).toBeNull()

    expect(client.getQueryData(ACTIVE_BRAIN_KEY)).toEqual(WORK)
  })

  it('removes stale brain-scoped caches on switch but keeps brain-picker state', async () => {
    installSwitchableBridge()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    client.setQueryData(ACTIVE_BRAIN_KEY, ACTIVE)
    // The cross-brain catalogue is brain-independent and must survive the switch.
    client.setQueryData(BRAINS_KEY, [ACTIVE])
    // Brain-scoped caches the previous brain populated — old-brain rows that must
    // not be rendered under the new brain (ids could even collide).
    client.setQueryData(['tasks'], [{ id: 'old-task', title: 'Old brain task' }])
    client.setQueryData(['people', 'p1'], { id: 'p1', name: 'Old brain person' })

    const { result } = renderHook(() => useOpenBrain(), { wrapper: withClient(client) })
    await result.current.mutateAsync(WORK.rootPath)

    // Every brain-scoped cache is gone, so the remounted workspace fetches fresh.
    expect(client.getQueryData(['tasks'])).toBeUndefined()
    expect(client.getQueryData(['people', 'p1'])).toBeUndefined()
    // Brain-picker state is preserved and reconciled: active-brain seeded, and the
    // catalogue now flags WORK active (prepended) with the old ACTIVE cleared, so
    // the switcher never briefly shows the previous brain active.
    expect(client.getQueryData(ACTIVE_BRAIN_KEY)).toEqual(WORK)
    expect(client.getQueryData(BRAINS_KEY)).toEqual([WORK, { ...ACTIVE, isActive: false }])
  })

  it('reconciles the catalogue so only the switched-to brain is active', async () => {
    // Bugbot Medium regression: after a switch the catalogue was only invalidated,
    // so a stale snapshot kept marking the old brain active and listed the new
    // brain under "other brains" until a refetch landed. The cache must be updated
    // coherently: the switched-to brain becomes the sole active entry in place.
    installSwitchableBridge()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    client.setQueryData(ACTIVE_BRAIN_KEY, ACTIVE)
    // A catalogue already holding both brains, with the previous one flagged active
    // and WORK present-but-inactive (the common case: switching to a listed brain).
    client.setQueryData(BRAINS_KEY, [ACTIVE, { ...WORK, isActive: false }])

    const { result } = renderHook(() => useOpenBrain(), { wrapper: withClient(client) })
    await result.current.mutateAsync(WORK.rootPath)

    const list = client.getQueryData<typeof ACTIVE[]>(BRAINS_KEY)
    expect(list).toEqual([{ ...ACTIVE, isActive: false }, WORK])
    // Exactly one active brain, and it is the one we switched to.
    expect(list?.filter((brain) => brain.isActive)).toEqual([WORK])
  })
})

describe('brain switch route', () => {
  beforeEach(() => window.history.replaceState(null, '', '/today'))

  async function switchFrom(path: string, target = WORK, previous: typeof ACTIVE | null = ACTIVE) {
    installFakeBridge({ respond: (command) => (command === 'open_brain' ? target : undefined) })
    window.history.replaceState({ keep: 'me' }, '', path)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(ACTIVE_BRAIN_KEY, previous)
    let pathAtSwitch: string | null = null
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.query.queryKey[0] === ACTIVE_BRAIN_KEY[0]) {
        pathAtSwitch ??= window.location.pathname + window.location.search
      }
    })
    const { result } = renderHook(() => useOpenBrain(), { wrapper: withClient(client) })
    await result.current.mutateAsync(target.rootPath)
    unsubscribe()
    return pathAtSwitch
  }

  it.each([
    '/people/p1',
    '/organizations/o1',
    '/projects/p1',
    '/tasks/t1',
    '/documents/d1',
    '/interactions/i1',
    '/assets/a1',
    '/chat?conversation=c1',
  ])('leaves %s for home before the new workspace reads the URL', async (path) => {
    expect(await switchFrom(path)).toBe('/today')
  })

  it.each(['/settings?section=brain', '/tasks?view=waiting', '/network?tab=people', '/chat'])(
    'keeps %s, which names no record',
    async (path) => {
      expect(await switchFrom(path)).toBe(path)
    },
  )

  it('also applies when the previous brain is unknown', async () => {
    expect(await switchFrom('/people/p1', WORK, null)).toBe('/today')
  })

  it('leaves the route alone when the active brain is reopened, since nothing remounts', async () => {
    expect(await switchFrom('/people/p1', ACTIVE)).toBe('/people/p1')
  })
})
