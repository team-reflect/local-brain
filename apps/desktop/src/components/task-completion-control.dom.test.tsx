// @vitest-environment jsdom
import { useState, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import type { LinkedTask, Task } from '@local-brain/core'
import { selectNeedsAttentionTasks } from '../lib/task-utils'
import { sortActiveProjectTasks } from '../surfaces/detail/project/project-active-tasks-card'
import { NeedsAttentionCard } from '../surfaces/today/needs-attention-card'
import {
  deferredCompletionWrite,
  installMutableTaskBridge,
  rawTaskRow,
} from '../test/task-completion-fixtures'
import { installFakeBridge, renderWithProviders } from '../test/utils'
import { TaskCompletionControl } from './task-completion-control'
import { TaskList } from './tasks'
import {
  COMPLETION_EXIT_LINGER_MS,
  pinCompletingOrder,
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  usePinnedCompletingOrder,
  useTaskCompletionFeedback,
} from './task-completion-feedback'

const soundSpies = vi.hoisted(() => ({
  primeCompletionSound: vi.fn(),
  playTaskCompleteSound: vi.fn(),
  playTaskReopenSound: vi.fn(),
}))

vi.mock('../lib/completion-sound', () => ({
  primeCompletionSound: soundSpies.primeCompletionSound,
  playTaskCompleteSound: soundSpies.playTaskCompleteSound,
  playTaskReopenSound: soundSpies.playTaskReopenSound,
}))

const originalMatchMedia = globalThis.matchMedia

function mockReducedMotion(matches: boolean): void {
  Object.defineProperty(globalThis, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

function CompletingProbe({ taskId }: { taskId: string }): ReactNode {
  const feedback = useTaskCompletionFeedback()
  return (
    <div>
      <span data-testid="completing-state">
        {feedback?.completingIds.has(taskId) ? 'completing' : 'idle'}
      </span>
      <button type="button" onClick={() => feedback?.clearAllCompleting()}>
        Clear all completing
      </button>
    </div>
  )
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  Object.defineProperty(globalThis, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

describe('TaskCompletionControl motion, spinner, rollback, and sound', () => {
  it('never triggers burst on initial mount for pre-completed tasks, bursts on interactive check, clears after 420ms, and clears immediately on reopen', async () => {
    vi.useFakeTimers()
    installFakeBridge()

    const preDoneRender = renderWithProviders(
      <TaskCompletionControl id="pre-done" title="Already done" status="done" />,
    )

    const preDoneCheckbox = screen.getByRole('checkbox', { name: 'Reopen Already done' })
    expect(preDoneCheckbox.getAttribute('data-just-checked')).toBeNull()
    expect(document.querySelector('[data-slot="check-halo"]')).toBeNull()
    expect(document.querySelectorAll('[data-slot="check-spark"]')).toHaveLength(0)
    preDoneRender.unmount()

    let setTaskStatus: (next: string) => void = () => {}
    function ControlledTaskHarness(): ReactNode {
      const [status, setStatus] = useState('open')
      setTaskStatus = setStatus
      return <TaskCompletionControl id="t1" title="Ship release" status={status} />
    }

    renderWithProviders(<ControlledTaskHarness />)
    const openCheckbox = screen.getByRole('checkbox', { name: 'Complete Ship release' })
    expect(openCheckbox.getAttribute('data-just-checked')).toBeNull()

    fireEvent.pointerDown(openCheckbox)
    expect(soundSpies.primeCompletionSound).toHaveBeenCalledTimes(1)

    fireEvent.click(openCheckbox)
    expect(soundSpies.playTaskCompleteSound).toHaveBeenCalledTimes(1)
    expect(soundSpies.playTaskReopenSound).not.toHaveBeenCalled()
    expect(openCheckbox.getAttribute('data-just-checked')).toBe('true')
    expect(document.querySelector('[data-slot="check-halo"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-slot="check-spark"]')).toHaveLength(6)

    // Let the fast SQLite write settle while the 420ms burst timer is still running.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(419)
    })
    expect(openCheckbox.getAttribute('data-just-checked')).toBe('true')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(openCheckbox.getAttribute('data-just-checked')).toBeNull()
    expect(document.querySelector('[data-slot="check-halo"]')).toBeNull()
    expect(document.querySelectorAll('[data-slot="check-spark"]')).toHaveLength(0)

    // Re-trigger burst then immediately reopen once settled to confirm burst clears synchronously without re-firing complete sound.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Complete Ship release' }))
    expect(openCheckbox.getAttribute('data-just-checked')).toBe('true')
    await act(async () => {
      setTaskStatus('done')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    fireEvent.click(screen.getByRole('checkbox', { name: 'Reopen Ship release' }))
    expect(soundSpies.playTaskReopenSound).toHaveBeenCalledTimes(1)
    expect(openCheckbox.getAttribute('data-just-checked')).toBeNull()
    expect(document.querySelector('[data-slot="check-halo"]')).toBeNull()

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  })

  it('keeps pending LoaderCircle mounted with opacity-0 for 250ms, then reveals spinning indicator on slow writes', async () => {
    vi.useFakeTimers()
    let resolveWrite: (value: number) => void = () => {}
    const pendingWrite = new Promise<number>((resolve) => {
      resolveWrite = resolve
    })
    installMutableTaskBridge({
      tasks: [rawTaskRow({ id: 'slow-1', title: 'Slow write task' })],
      completionWrite: pendingWrite,
    })

    renderWithProviders(<TaskCompletionControl id="slow-1" title="Slow write task" status="open" />)

    const checkbox = screen.getByRole('checkbox', { name: 'Complete Slow write task' })
    fireEvent.click(checkbox)

    // Immediately pending: accessible status and aria-busy are present, but spinner stays hidden during fast burst window.
    await act(async () => {
      await Promise.resolve()
    })
    expect(checkbox.getAttribute('aria-busy')).toBe('true')
    expect(checkbox.className).toContain('disabled:opacity-100')

    const spinner = screen.getByLabelText('Updating Slow write task')
    expect(spinner.getAttribute('class')).toContain('opacity-0')
    expect(spinner.getAttribute('class')).not.toContain('animate-spin')
    expect(document.querySelector('[data-slot="check-halo"]')).not.toBeNull()

    act(() => {
      vi.advanceTimersByTime(249)
    })
    expect(spinner.getAttribute('class')).toContain('opacity-0')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(spinner.getAttribute('class')).toContain('opacity-100')
    expect(spinner.getAttribute('class')).toContain('animate-spin')
    expect(document.querySelector('[data-slot="check-halo"]')).toBeNull()

    await act(async () => {
      resolveWrite(1)
      await pendingWrite
    })
    expect(screen.queryByLabelText('Updating Slow write task')).toBeNull()
    expect(checkbox.getAttribute('aria-busy')).toBe('false')
  })

  it('lingers completingIds for 460ms normally and skips linger completely under prefers-reduced-motion', () => {
    vi.useFakeTimers()
    installFakeBridge()
    mockReducedMotion(false)

    const { unmount } = renderWithProviders(
      <TaskCompletionFeedbackProvider>
        <TaskCompletionControl id="linger-1" title="Linger task" status="open" />
        <CompletingProbe taskId="linger-1" />
      </TaskCompletionFeedbackProvider>,
    )

    fireEvent.click(screen.getByRole('checkbox', { name: 'Complete Linger task' }))
    expect(screen.getByTestId('completing-state').textContent).toBe('completing')

    act(() => {
      vi.advanceTimersByTime(COMPLETION_EXIT_LINGER_MS - 1)
    })
    expect(screen.getByTestId('completing-state').textContent).toBe('completing')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByTestId('completing-state').textContent).toBe('idle')
    unmount()

    mockReducedMotion(true)
    renderWithProviders(
      <TaskCompletionFeedbackProvider>
        <TaskCompletionControl id="reduced-1" title="Reduced task" status="open" />
        <CompletingProbe taskId="reduced-1" />
      </TaskCompletionFeedbackProvider>,
    )

    fireEvent.click(screen.getByRole('checkbox', { name: 'Complete Reduced task' }))
    expect(screen.getByTestId('completing-state').textContent).toBe('idle')
  })

  it('clears all lingering completingIds immediately when clearAllCompleting is invoked', () => {
    vi.useFakeTimers()
    installFakeBridge()
    mockReducedMotion(false)

    renderWithProviders(
      <TaskCompletionFeedbackProvider>
        <TaskCompletionControl id="switch-1" title="Active task" status="open" />
        <CompletingProbe taskId="switch-1" />
      </TaskCompletionFeedbackProvider>,
    )

    fireEvent.click(screen.getByRole('checkbox', { name: 'Complete Active task' }))
    expect(screen.getByTestId('completing-state').textContent).toBe('completing')

    fireEvent.click(screen.getByRole('button', { name: 'Clear all completing' }))
    expect(screen.getByTestId('completing-state').textContent).toBe('idle')
  })

  it('cancels completing linger and burst immediately on write error rollback', async () => {
    vi.useFakeTimers()
    mockReducedMotion(false)
    const deferred = deferredCompletionWrite()
    installMutableTaskBridge({
      tasks: [rawTaskRow({ id: 'err-1', title: 'Failing task' })],
      completionWrite: deferred.promise,
    })

    renderWithProviders(
      <TaskCompletionFeedbackProvider>
        <TaskCompletionFeedback />
        <TaskCompletionControl id="err-1" title="Failing task" status="open" />
        <CompletingProbe taskId="err-1" />
      </TaskCompletionFeedbackProvider>,
    )

    const checkbox = screen.getByRole('checkbox', { name: 'Complete Failing task' })
    fireEvent.click(checkbox)
    expect(checkbox.getAttribute('data-just-checked')).toBe('true')
    expect(screen.getByTestId('completing-state').textContent).toBe('completing')

    await act(async () => {
      deferred.reject(new Error('Disk full'))
      await deferred.promise.catch(() => undefined)
      await Promise.resolve()
    })

    expect(checkbox.getAttribute('data-just-checked')).toBeNull()
    expect(document.querySelector('[data-slot="check-halo"]')).toBeNull()
    expect(screen.getByTestId('completing-state').textContent).toBe('idle')
    expect(screen.getByRole('alert').textContent).toContain('Could not complete Failing task: Disk full')
  })

  it('retains completing tasks in NeedsAttention items without inflating totalCount and holds project row order', () => {
    const doneTask: Task = {
      id: 't-done',
      title: 'Finishing task',
      description: null,
      status: 'done',
      priority: 1,
      projectId: null,
      dueAt: '2026-11-30',
      scheduledFor: null,
      completedAt: '2026-11-29T10:00:00.000Z',
      originDocumentId: null,
      originInteractionId: null,
      sourceRecordType: null,
      sourceRecordId: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-29T10:00:00.000Z',
      archivedAt: null,
    }
    const openTask: Task = {
      ...doneTask,
      id: 't-open',
      title: 'Still open',
      status: 'open',
      dueAt: '2026-12-01',
      completedAt: null,
    }

    const retained = selectNeedsAttentionTasks(
      [doneTask, openTask],
      '2026-11-29',
      8,
      new Set(['t-done']),
    )
    expect(retained.totalCount).toBe(1)
    expect(retained.items.map((item) => item.id)).toEqual(['t-done', 't-open'])

    const linkedDone: LinkedTask = {
      id: 't-done',
      kind: 'task',
      title: 'Finishing task',
      status: 'done',
      priority: 1,
      dueAt: '2026-11-30',
      scheduledFor: null,
      subtitle: null,
    }
    const linkedOpen: LinkedTask = {
      ...linkedDone,
      id: 't-open',
      title: 'Later task',
      status: 'open',
      dueAt: '2026-12-02',
    }

    expect(
      sortActiveProjectTasks([linkedDone, linkedOpen], '2026-11-29', new Set(['t-done'])).map(
        (item) => item.id,
      ),
    ).toEqual(['t-done', 't-open'])
    expect(
      sortActiveProjectTasks([linkedDone, linkedOpen], '2026-11-29').map((item) => item.id),
    ).toEqual(['t-open', 't-done'])

    // A waiting task completing keeps its pre-completion waiting rank instead of jumping above open tasks.
    const linkedWaitingDone: LinkedTask = {
      ...linkedDone,
      id: 't-wait',
      title: 'Alpha waiting',
      status: 'done',
      dueAt: null,
    }
    const linkedUndatedOpen: LinkedTask = {
      ...linkedDone,
      id: 't-open-b',
      title: 'Beta open',
      status: 'open',
      dueAt: null,
    }
    expect(
      sortActiveProjectTasks(
        [linkedWaitingDone, linkedUndatedOpen],
        '2026-11-29',
        new Map([['t-wait', 'waiting']]),
      ).map((item) => item.id),
    ).toEqual(['t-open-b', 't-wait'])

    // NeedsAttentionCard counts only displayed nonterminal tasks when computing overflow "+N more".
    installFakeBridge()
    renderWithProviders(
      <TaskCompletionFeedbackProvider>
        <NeedsAttentionCard
          tasks={[doneTask, openTask]}
          totalCount={2}
          hasAnyActiveTasks={true}
          today="2026-11-29"
          projectNames={new Map()}
          completingIds={new Set(['t-done'])}
          isPending={false}
          isError={false}
          hasData={true}
          error={null}
          onRetry={vi.fn()}
          onOpenTask={vi.fn()}
          onViewAll={vi.fn()}
        />
      </TaskCompletionFeedbackProvider>,
    )
    expect(screen.getByRole('button', { name: '+1 more active task' })).toBeDefined()
  })

  it('pins completing items in their pre-completion slots even when incoming items reorder', () => {
    const a = { id: 'a' }
    const b = { id: 'b' }
    const c = { id: 'c' }
    const d = { id: 'd' }
    const e = { id: 'e' }

    // Worst-case jump: completing item 'c' arrives at index 0 ahead of 'a' and 'b'.
    expect(
      pinCompletingOrder([c, a, b, d], ['a', 'b', 'c', 'd'], new Set(['c'])).map((item) => item.id),
    ).toEqual(['a', 'b', 'c', 'd'])

    // Rapid second completion ('a' + 'c') keeps all surviving items pinned and appends newcomers at the end.
    expect(
      pinCompletingOrder([c, a, d, b, e], ['a', 'b', 'c', 'd'], new Set(['a', 'c'])).map(
        (item) => item.id,
      ),
    ).toEqual(['a', 'b', 'c', 'd', 'e'])

    // Once no visible item is completing, incoming sorted order takes effect immediately.
    expect(
      pinCompletingOrder([d, b, a], ['a', 'b', 'c', 'd'], new Set(['c'])).map((item) => item.id),
    ).toEqual(['d', 'b', 'a'])
  })

  it('preserves pre-completion waiting badges while suppressing done badges on exiting TaskList rows', () => {
    installFakeBridge()
    renderWithProviders(
      <TaskCompletionFeedbackProvider>
        <TaskList
          tasks={[
            { id: 't-wait', title: 'Waiting task', status: 'done' },
            { id: 't-open', title: 'Open task', status: 'done' },
          ]}
          completingIds={new Set(['t-wait', 't-open'])}
          completingStatuses={
            new Map([
              ['t-wait', 'waiting'],
              ['t-open', 'open'],
            ])
          }
          exitOnComplete
        />
      </TaskCompletionFeedbackProvider>,
    )

    expect(screen.getByText('Waiting')).toBeDefined()
    expect(screen.queryByText('Done')).toBeNull()
  })

  it('records newly displayed rows during overlapping completions and resets pinned order on resetKey changes', () => {
    function PinnedProbe({
      items,
      completingIds,
      resetKey,
    }: {
      items: readonly { id: string }[]
      completingIds: ReadonlySet<string>
      resetKey: string
    }): ReactNode {
      const pinned = usePinnedCompletingOrder(items, completingIds, resetKey)
      return <div data-testid="pinned-ids">{pinned.map((item) => item.id).join(',')}</div>
    }

    const { rerender } = renderWithProviders(
      <PinnedProbe items={[{ id: 'a' }, { id: 'b' }]} completingIds={new Set()} resetKey="stale:all" />,
    )
    expect(screen.getByTestId('pinned-ids').textContent).toBe('a,b')

    // Start completing 'a', while two new rows 'c' and 'd' enter the list.
    rerender(
      <PinnedProbe
        items={[{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]}
        completingIds={new Set(['a'])}
        resetKey="stale:all"
      />,
    )
    expect(screen.getByTestId('pinned-ids').textContent).toBe('a,b,c,d')

    // Check off 'd' before 'a' finishes; incoming sort moves 'd' ahead of 'c', but pinned order holds.
    rerender(
      <PinnedProbe
        items={[{ id: 'd' }, { id: 'a' }, { id: 'b' }, { id: 'c' }]}
        completingIds={new Set(['a', 'd'])}
        resetKey="stale:all"
      />,
    )
    expect(screen.getByTestId('pinned-ids').textContent).toBe('a,b,c,d')

    // Switching view/filter via resetKey immediately adopts the destination view's own order.
    rerender(
      <PinnedProbe
        items={[{ id: 'z' }, { id: 'd' }, { id: 'a' }]}
        completingIds={new Set(['a', 'd'])}
        resetKey="all:all"
      />,
    )
    expect(screen.getByTestId('pinned-ids').textContent).toBe('z,d,a')
  })
})
