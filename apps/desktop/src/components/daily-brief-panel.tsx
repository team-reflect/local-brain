import type { ReactNode } from 'react'
import { LoaderCircle, RefreshCw } from 'lucide-react'
import type { DailyBriefNote, Task } from '@local-brain/core'
import { DailyBriefText } from './daily-brief-text'
import { cn } from '../lib/utils'
import { Alert } from './alert'
import { Button } from './button'
import { Loading } from './loading'

/** Props for {@link DailyBriefPanel}. */
export interface DailyBriefPanelProps {
  note: DailyBriefNote | null
  tasks: readonly Task[] | undefined
  loading: boolean
  generating: boolean
  error: Error | null
  loadError: Error | null
  detectionError?: Error | null
  providersReady: boolean
  settingsLoading: boolean
  onGenerate: () => void
  onRetry: () => void
  onRetryDetection?: () => void
  onConfigure: () => void
}

/** Daily brief with a timestamp and a compact regeneration button. */
export function DailyBriefPanel({
  note,
  tasks,
  loading,
  generating,
  error,
  loadError,
  detectionError = null,
  providersReady,
  settingsLoading,
  onGenerate,
  onRetry,
  onRetryDetection,
  onConfigure,
}: DailyBriefPanelProps): ReactNode {
  const hasBrief = note !== null
  const briefTimestamp = note?.generatedAt ?? note?.updatedAt ?? note?.createdAt ?? null
  const disabled = loading || generating || settingsLoading

  const headerAction = hasBrief ? (
    providersReady ? (
      <Button
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={onGenerate}
        title={generating ? 'Generating' : 'Regenerate'}
        className="size-7 rounded-full p-0 text-muted-foreground hover:text-foreground"
      >
        {generating ? <LoaderCircle aria-hidden className="size-3 animate-spin" /> : null}
        {!generating ? <RefreshCw aria-hidden className="size-3" /> : null}
        <span className="sr-only">{generating ? 'Generating' : 'Regenerate'}</span>
      </Button>
    ) : detectionError ? (
      onRetryDetection ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={settingsLoading}
          onClick={onRetryDetection}
          className="h-auto px-0 text-xs font-medium text-muted-foreground underline-offset-4 hover:bg-transparent hover:text-foreground hover:underline"
        >
          Retry AI check
        </Button>
      ) : null
    ) : (
      <Button
        size="sm"
        variant="ghost"
        disabled={settingsLoading}
        onClick={onConfigure}
        className="h-auto px-0 text-xs font-medium text-muted-foreground underline-offset-4 hover:bg-transparent hover:text-foreground hover:underline"
      >
        Configure AI
      </Button>
    )
  ) : null

  const emptyAction = providersReady ? (
    <Button size="sm" variant="primary" disabled={disabled} onClick={onGenerate}>
      {generating ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : null}
      {generating ? 'Generating' : 'Generate'}
    </Button>
  ) : detectionError ? (
    onRetryDetection ? (
      <Button size="sm" variant="outline" disabled={settingsLoading} onClick={onRetryDetection}>
        Retry AI check
      </Button>
    ) : null
  ) : (
    <Button size="sm" variant="primary" disabled={settingsLoading} onClick={onConfigure}>
      Configure AI
    </Button>
  )

  return (
    <section aria-label="Daily brief" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2>Daily brief</h2>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {briefTimestamp ? (
            <span className="tabular-nums text-xs text-muted-foreground">
              Updated {formatGeneratedAt(briefTimestamp)}
            </span>
          ) : null}
          {headerAction}
        </div>
      </div>

      <div
        className={cn(
          'text-sm leading-[1.55]',
          !hasBrief && 'flex min-h-24 flex-col items-center justify-center gap-3 text-center',
        )}
      >
        {loadError ? (
          <Alert variant="error" className="mb-3">
            Could not load the daily brief.
            <Button className="ml-2" size="sm" variant="outline" onClick={onRetry}>
              Retry
            </Button>
          </Alert>
        ) : error ? (
          <Alert variant="error" className="mb-3">
            {error.message}
          </Alert>
        ) : detectionError ? (
          <Alert variant="error" className="mb-3">
            Could not check local AI CLI status.
            {onRetryDetection ? (
              <Button className="ml-2" size="sm" variant="outline" onClick={onRetryDetection}>
                Retry
              </Button>
            ) : null}
          </Alert>
        ) : null}

        {loadError && !hasBrief ? null : generating && !hasBrief ? (
          <div
            role="status"
            aria-label="Generating daily brief"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <LoaderCircle aria-hidden className="size-4 animate-spin" />
            <span>Generating brief...</span>
          </div>
        ) : loading ? (
          <Loading />
        ) : hasBrief ? (
          <DailyBriefText key={note.id} content={note.content} tasks={tasks} />
        ) : (
          <>
            <p className="max-w-md text-sm leading-6 text-muted-foreground">
              See what changed and what matters today.
            </p>
            {emptyAction}
          </>
        )}
      </div>
    </section>
  )
}

function formatGeneratedAt(value: string): string {
  return new Date(value).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })
}
