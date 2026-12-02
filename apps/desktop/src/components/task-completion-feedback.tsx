import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { Alert } from './alert'

/** Duration a completing row lingers in filtered lists so burst, strikethrough, and exit finish. */
export const COMPLETION_EXIT_LINGER_MS = 460

export interface TaskCompletionFailure {
  taskId: string
  title: string
  action: 'complete' | 'reopen'
  message: string
}

interface TaskCompletionFeedbackContextValue {
  failures: readonly TaskCompletionFailure[]
  reportFailure: (failure: TaskCompletionFailure) => void
  clearFailure: (taskId: string) => void
  completingIds: ReadonlySet<string>
  markCompleting: (taskId: string) => void
  clearCompleting: (taskId: string) => void
  clearAllCompleting: () => void
}

const TaskCompletionFeedbackContext = createContext<TaskCompletionFeedbackContextValue | null>(null)

function prefersReducedMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

/** Keep completion failures and brief completing-linger ids scoped to a task surface. */
export function TaskCompletionFeedbackProvider({ children }: { children: ReactNode }): ReactNode {
  const [failures, setFailures] = useState<TaskCompletionFailure[]>([])
  const [completingIds, setCompletingIds] = useState<ReadonlySet<string>>(() => new Set())
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const reportFailure = useCallback((failure: TaskCompletionFailure): void => {
    setFailures((current) => [
      ...current.filter((candidate) => candidate.taskId !== failure.taskId),
      failure,
    ])
  }, [])

  const clearFailure = useCallback((taskId: string): void => {
    setFailures((current) => current.filter((failure) => failure.taskId !== taskId))
  }, [])

  const clearCompleting = useCallback((taskId: string): void => {
    const existing = timersRef.current.get(taskId)
    if (existing !== undefined) {
      clearTimeout(existing)
      timersRef.current.delete(taskId)
    }
    setCompletingIds((current) => {
      if (!current.has(taskId)) return current
      const next = new Set(current)
      next.delete(taskId)
      return next
    })
  }, [])

  const clearAllCompleting = useCallback((): void => {
    for (const timer of timersRef.current.values()) clearTimeout(timer)
    timersRef.current.clear()
    setCompletingIds((current) => (current.size === 0 ? current : new Set()))
  }, [])

  const markCompleting = useCallback((taskId: string): void => {
    if (prefersReducedMotion()) return

    const existing = timersRef.current.get(taskId)
    if (existing !== undefined) {
      clearTimeout(existing)
    }

    setCompletingIds((current) => {
      if (current.has(taskId)) return current
      const next = new Set(current)
      next.add(taskId)
      return next
    })

    const timer = setTimeout(() => {
      timersRef.current.delete(taskId)
      setCompletingIds((current) => {
        if (!current.has(taskId)) return current
        const next = new Set(current)
        next.delete(taskId)
        return next
      })
    }, COMPLETION_EXIT_LINGER_MS)
    timersRef.current.set(taskId, timer)
  }, [])

  const value = useMemo<TaskCompletionFeedbackContextValue>(
    () => ({
      failures,
      reportFailure,
      clearFailure,
      completingIds,
      markCompleting,
      clearCompleting,
      clearAllCompleting,
    }),
    [
      clearAllCompleting,
      clearCompleting,
      clearFailure,
      completingIds,
      failures,
      markCompleting,
      reportFailure,
    ],
  )

  return (
    <TaskCompletionFeedbackContext.Provider value={value}>
      {children}
    </TaskCompletionFeedbackContext.Provider>
  )
}

/** Render the scoped task completion failures as assertive, task-specific alerts. */
export function TaskCompletionFeedback(): ReactNode {
  const feedback = useTaskCompletionFeedback()
  if (!feedback || feedback.failures.length === 0) return null

  return (
    <div className="flex flex-col gap-2">
      {feedback.failures.map((failure) => (
        <Alert key={failure.taskId} variant="error">
          Could not {failure.action} {failure.title}: {failure.message}
        </Alert>
      ))}
    </div>
  )
}

/** Access the nearest scoped completion feedback store, if a surface provides one. */
export function useTaskCompletionFeedback(): TaskCompletionFeedbackContextValue | null {
  return useContext(TaskCompletionFeedbackContext)
}
