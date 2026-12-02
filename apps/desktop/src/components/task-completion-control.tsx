import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { AlertCircle, LoaderCircle } from 'lucide-react'
import { Checkbox as CheckboxPrimitive } from 'radix-ui'
import {
  playTaskCompleteSound,
  playTaskReopenSound,
  primeCompletionSound,
} from '../lib/completion-sound'
import { useSetTaskCompleted } from '../lib/queries'
import { cn, errorMessage } from '../lib/utils'
import { useTaskCompletionFeedback } from './task-completion-feedback'

const CHECK_BURST_MS = 420
const PENDING_SPINNER_DELAY_MS = 250

type SparkStyle = CSSProperties & {
  '--lb-sx': string
  '--lb-sy': string
  '--lb-rot'?: string
}

interface CheckSparkSpec {
  className: string
  style: SparkStyle
}

// 6 radial micro-sparks bounded <= 16.5px from checkbox center so they never clip inside tight tables.
const CHECK_SPARKS: readonly CheckSparkSpec[] = [
  {
    className: 'h-[2.5px] w-[2.5px] bg-primary',
    style: { '--lb-sx': '4.3px', '--lb-sy': '-13.3px' },
  },
  {
    className: 'h-[3.5px] w-[1.5px] bg-primary/75',
    style: { '--lb-sx': '14.1px', '--lb-sy': '-3.5px', '--lb-rot': '76deg' },
  },
  {
    className: 'h-[2px] w-[2px] bg-primary/60',
    style: { '--lb-sx': '9.4px', '--lb-sy': '9.0px' },
  },
  {
    className: 'h-[3.5px] w-[1.5px] bg-primary',
    style: { '--lb-sx': '-4.3px', '--lb-sy': '13.3px', '--lb-rot': '18deg' },
  },
  {
    className: 'h-[2.5px] w-[2.5px] bg-primary/75',
    style: { '--lb-sx': '-13.1px', '--lb-sy': '3.3px' },
  },
  {
    className: 'h-[3.5px] w-[1.5px] bg-primary/85',
    style: { '--lb-sx': '-9.7px', '--lb-sy': '-10.1px', '--lb-rot': '136deg' },
  },
]

interface TaskCompletionControlProps {
  id: string
  title: string
  status: string
  updatedAt?: string | undefined
  className?: string
  disabled?: boolean
  onPendingChange?: (pending: boolean) => void
}

/** A reusable, reversible task checkbox with tactile check-off motion, sound, and deferred pending feedback. */
export function TaskCompletionControl({
  id,
  title,
  status,
  updatedAt,
  className,
  disabled = false,
  onPendingChange,
}: TaskCompletionControlProps): ReactNode {
  const feedback = useTaskCompletionFeedback()
  const [optimisticChecked, setOptimisticChecked] = useState<boolean | null>(null)
  const [justChecked, setJustChecked] = useState(false)
  const [showPendingSpinner, setShowPendingSpinner] = useState(false)
  const burstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearBurst = useCallback((): void => {
    if (burstTimerRef.current !== null) {
      clearTimeout(burstTimerRef.current)
      burstTimerRef.current = null
    }
    setJustChecked(false)
  }, [])

  const triggerBurst = useCallback((): void => {
    if (burstTimerRef.current !== null) {
      clearTimeout(burstTimerRef.current)
    }
    setJustChecked(true)
    burstTimerRef.current = setTimeout(() => {
      burstTimerRef.current = null
      setJustChecked(false)
    }, CHECK_BURST_MS)
  }, [])

  useEffect(() => {
    return () => {
      if (burstTimerRef.current !== null) {
        clearTimeout(burstTimerRef.current)
        burstTimerRef.current = null
      }
    }
  }, [])

  const mutation = useSetTaskCompleted({
    onError: (cause, input) => {
      clearBurst()
      setOptimisticChecked(null)
      feedback?.clearCompleting(id)
      feedback?.reportFailure({
        taskId: id,
        title,
        action: input.completed ? 'complete' : 'reopen',
        message: errorMessage(cause),
      })
    },
  })

  const statusCompleted = status === 'done'
  useEffect(() => {
    if (optimisticChecked !== null && statusCompleted === optimisticChecked) {
      setOptimisticChecked(null)
    }
  }, [optimisticChecked, statusCompleted])

  useEffect(() => {
    if (!mutation.isPending) {
      setShowPendingSpinner(false)
      return
    }
    const timer = setTimeout(() => {
      setShowPendingSpinner(true)
    }, PENDING_SPINNER_DELAY_MS)
    return () => clearTimeout(timer)
  }, [mutation.isPending])

  const errorId = useId()
  const completed = optimisticChecked ?? statusCompleted
  const label = completed ? `Reopen ${title}` : `Complete ${title}`
  const mutationError = mutation.isError && feedback === null ? errorMessage(mutation.error) : null

  function stopRowClick(event: MouseEvent<HTMLButtonElement>): void {
    event.stopPropagation()
  }

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <span className="relative inline-flex shrink-0 items-center justify-center">
        <CheckboxPrimitive.Root
          data-slot="checkbox"
          data-just-checked={justChecked ? 'true' : undefined}
          checked={completed}
          disabled={disabled || mutation.isPending}
          onPointerDown={() => {
            if (!disabled && !mutation.isPending) {
              primeCompletionSound()
            }
          }}
          onClick={stopRowClick}
          onCheckedChange={(checked) => {
            const nextCompleted = checked === true
            feedback?.clearFailure(id)
            mutation.reset()
            setOptimisticChecked(nextCompleted)
            if (nextCompleted) {
              triggerBurst()
              playTaskCompleteSound()
              feedback?.markCompleting(id, { status, updatedAt })
            } else {
              clearBurst()
              playTaskReopenSound()
              feedback?.clearCompleting(id)
            }
            onPendingChange?.(true)
            mutation.mutate(
              { id, completed: nextCompleted },
              {
                onSettled: () => {
                  setOptimisticChecked(null)
                  onPendingChange?.(false)
                },
              },
            )
          }}
          aria-label={label}
          aria-busy={mutation.isPending}
          aria-describedby={mutationError ? errorId : undefined}
          className={cn(
            "lb-task-checkbox peer relative flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px] text-primary-foreground outline-none before:content-[''] before:absolute before:-inset-1.5 before:rounded-full focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:shadow-[inset_0_1px_0_hsl(0_0%_100%/0.28),0_1px_2px_hsl(var(--primary)/0.25)] dark:data-[state=checked]:shadow-[inset_0_1px_0_hsl(0_0%_100%/0.22),0_0_8px_hsl(var(--primary)/0.30)]",
            disabled ? 'disabled:opacity-50' : 'disabled:opacity-100',
            mutation.isPending &&
              showPendingSpinner &&
              'border-transparent bg-transparent shadow-none data-[state=checked]:border-transparent data-[state=checked]:bg-transparent data-[state=checked]:shadow-none [&_[data-slot=checkbox-indicator]]:opacity-0',
            className,
          )}
        >
          <CheckboxPrimitive.Indicator
            data-slot="checkbox-indicator"
            className="flex items-center justify-center text-current"
          >
            <svg viewBox="0 0 16 16" fill="none" className="size-4" aria-hidden="true">
              <path
                d="M4.6 8.35L6.95 10.65L11.55 5.45"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="lb-check-path"
              />
            </svg>
          </CheckboxPrimitive.Indicator>
        </CheckboxPrimitive.Root>

        {justChecked && !showPendingSpinner ? (
          <>
            <span
              aria-hidden="true"
              data-slot="check-halo"
              className="lb-check-halo pointer-events-none absolute inset-0 rounded-full border-[1.5px] border-primary/65 dark:border-primary/80"
            />
            <span
              aria-hidden="true"
              data-slot="check-sparks"
              className="lb-check-sparks pointer-events-none absolute top-1/2 left-1/2 size-0 overflow-visible"
            >
              {CHECK_SPARKS.map((spark, index) => (
                <span
                  key={index}
                  data-slot="check-spark"
                  className={cn('lb-check-spark absolute rounded-full', spark.className)}
                  style={spark.style}
                />
              ))}
            </span>
          </>
        ) : null}

        {mutation.isPending ? (
          <LoaderCircle
            aria-label={`Updating ${title}`}
            className={cn(
              'pointer-events-none absolute size-3 text-muted-foreground transition-opacity duration-150',
              showPendingSpinner ? 'animate-spin opacity-100' : 'opacity-0',
            )}
          />
        ) : null}
      </span>
      {mutationError ? (
        <span
          id={errorId}
          role="alert"
          title={mutationError}
          aria-label={`Could not update ${title}: ${mutationError}`}
          className="text-destructive"
        >
          <AlertCircle aria-hidden className="size-3.5" />
        </span>
      ) : null}
    </span>
  )
}
