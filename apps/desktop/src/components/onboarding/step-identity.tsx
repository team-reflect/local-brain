import type { ReactNode } from 'react'
import {
  useActiveBrain,
  useDatabasePath,
  useEmbeddingsStatus,
  useSetEmbeddingsEnabled,
} from '../../lib/queries'
import { sectionLabel } from '../../lib/ui'
import { cn, errorMessage } from '../../lib/utils'
import { Alert } from '../alert'
import { Badge } from '../badge'
import { BrainSwatch } from '../brain-swatch'
import { Input } from '../ui/input'

export type IdentityInvalidField = 'fullName' | 'emails'

export interface StepIdentityProps {
  fullName: string
  emails: string
  onFullNameChange: (value: string) => void
  onEmailsChange: (value: string) => void
  saving?: boolean
  invalidField?: IdentityInvalidField | null
  saveError?: unknown
  onSubmit?: () => void
}

const IDENTITY_ERROR_ID = 'onboarding-identity-error'

/**
 * Onboarding Step 1: confirm the active local brain, capture the user's self
 * profile (name and email addresses), and optionally toggle on-device semantic
 * search.
 */
export function StepIdentity({
  fullName,
  emails,
  onFullNameChange,
  onEmailsChange,
  saving = false,
  invalidField = null,
  saveError,
  onSubmit,
}: StepIdentityProps): ReactNode {
  const activeBrain = useActiveBrain()
  const dbPath = useDatabasePath()
  const embeddings = useEmbeddingsStatus()
  const setEmbeddingsEnabled = useSetEmbeddingsEnabled()

  const brainName = activeBrain.data?.name ?? 'Local Brain'
  const resolvedPath = activeBrain.data?.databasePath ?? dbPath.data ?? 'Resolving…'
  const embeddingsStatus = embeddings.data
  const semanticUnsupported = embeddingsStatus?.runtime.status === 'unsupported'
  const semanticEnabled = embeddingsStatus?.enabled ?? false

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit?.()
      }}
    >
      <div>
        <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-foreground">
          Who does this brain belong to?
        </h3>
        <p className="mt-1 text-xs text-pretty text-muted-foreground">
          Your name and email(s) anchor your network graph and help syncs separate sent replies
          from incoming messages.
        </p>
      </div>

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/70 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrainSwatch color={activeBrain.data?.color} className="size-4 shrink-0" />
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-foreground">{brainName}</div>
            <div
              data-selectable="true"
              className="truncate font-mono text-[11px] text-muted-foreground select-text"
            >
              {resolvedPath}
            </div>
          </div>
        </div>
        <Badge tone="success" className="shrink-0 font-mono text-[10px]">
          Local only
        </Badge>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label htmlFor="onboarding-self-name" className="block space-y-1">
          <span className={sectionLabel}>Your full name</span>
          <Input
            id="onboarding-self-name"
            value={fullName}
            disabled={saving}
            aria-invalid={saveError && invalidField === 'fullName' ? true : undefined}
            aria-describedby={
              saveError && invalidField === 'fullName' ? IDENTITY_ERROR_ID : undefined
            }
            onChange={(event) => onFullNameChange(event.target.value)}
            placeholder="Your full name"
            autoComplete="name"
            className="h-8 text-xs"
          />
        </label>

        <label htmlFor="onboarding-self-emails" className="block space-y-1">
          <span className={sectionLabel}>Your email address(es)</span>
          <Input
            id="onboarding-self-emails"
            value={emails}
            disabled={saving}
            aria-invalid={saveError && invalidField === 'emails' ? true : undefined}
            aria-describedby={
              saveError && invalidField === 'emails' ? IDENTITY_ERROR_ID : undefined
            }
            onChange={(event) => onEmailsChange(event.target.value)}
            placeholder="you@example.com, work@company.com"
            autoComplete="email"
            className="h-8 font-mono text-xs"
          />
        </label>
      </div>

      {saveError ? (
        <div id={IDENTITY_ERROR_ID}>
          <Alert variant="error">{errorMessage(saveError)}</Alert>
        </div>
      ) : null}

      {!semanticUnsupported ? (
        <div className="space-y-2 rounded-lg border border-border bg-background/70 p-3">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">
                Enable on-device semantic search
              </div>
              <p className="mt-0.5 text-[11px] text-pretty text-muted-foreground">
                Downloads EmbeddingGemma (~330 MB) once in the background for hybrid meaning
                search.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={semanticEnabled}
              aria-label="Enable on-device semantic search"
              disabled={embeddings.isPending || setEmbeddingsEnabled.isPending}
              onClick={() => setEmbeddingsEnabled.mutate(!semanticEnabled)}
              className={cn(
                'relative inline-flex h-5 w-9 shrink-0 cursor-default select-none items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50',
                semanticEnabled ? 'border-primary bg-primary' : 'border-border bg-secondary',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform',
                  semanticEnabled ? 'translate-x-4' : 'translate-x-0.5',
                )}
              />
            </button>
          </div>
          {setEmbeddingsEnabled.error ? (
            <Alert variant="error">{errorMessage(setEmbeddingsEnabled.error)}</Alert>
          ) : null}
        </div>
      ) : null}
    </form>
  )
}
