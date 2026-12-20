import type { ReactNode } from 'react'
import { ArrowRight, RefreshCw, X } from 'lucide-react'
import { Button } from '../../components/button'
import { SyncRunDetails } from '../../components/onboarding/sync-run-details'
import { useImportProgress, useSyncRunReport } from '../../lib/queries'
import { agentNames, type SetupDraft } from '../../lib/setup-draft'
import { useRouter } from '../../routing/router'
import { useOnboardingModal } from '../../providers/onboarding-modal'

/** Resume the exact handoff. Do not infer scheduler health from record activity. */
export function SetupProgress({
  root,
  draft,
  dismiss,
}: {
  root: string
  draft: SetupDraft
  dismiss: () => void
}): ReactNode {
  const { openOnboarding } = useOnboardingModal()
  const progress = useImportProgress(root, draft)
  const report = useSyncRunReport(root)
  const { navigate } = useRouter()
  const readFailed = progress.isEnabled && progress.isError
  const example = progress.data?.find((row) => row.example)?.example
  const count = progress.data?.filter((s) => s.count > 0).length ?? 0
  const all = draft.sources.length > 0 && count === draft.sources.length
  const agent = draft.agent ? agentNames[draft.agent] : 'your assistant'
  const checking = progress.isEnabled && progress.isPending
  const title = draft.matched
    ? 'Managed by your Antigravity task'
    : draft.skipped
      ? 'Your brain is ready'
      : !draft.copiedAt
        ? 'Pick up where you left off'
        : all
          ? 'New records from every selected source'
          : count
            ? 'Your first records are here'
            : `Waiting for ${agent}`
  const detail = draft.matched
    ? 'Folder confirmed by you. Check the task for updates.'
    : draft.skipped
      ? 'You can choose sources whenever you’re ready.'
      : !draft.copiedAt
        ? 'Your setup choices are saved for this brain.'
        : `${count} of ${draft.sources.length} sources with new records. ${draft.cadence === 'daily' ? 'Instructions include daily updates.' : 'One-time import.'}`
  return (
    <section
      aria-label="Setup progress"
      className="flex flex-wrap items-center gap-3 rounded-2xl bg-primary/5 p-3.5"
    >
      <RefreshCw size={18} aria-hidden className="shrink-0 text-primary" />
      <div className="min-w-44 flex-1">
        <div role="status">
          {checking && <p className="text-sm">Checking for new records…</p>}
          {(!progress.isEnabled || progress.data) && (
            <>
              <h2 className="text-sm font-semibold">{title}</h2>
              <p className="text-xs text-muted-foreground">{detail}</p>
            </>
          )}
          {readFailed && <p className="text-sm">Couldn’t check for new records.</p>}
        </div>
        <div aria-live="polite">
          {report.data ? (
            <SyncRunDetails report={report.data} />
          ) : report.isError ? (
            <p className="text-xs">Couldn’t read the latest sync report.</p>
          ) : (
            (draft.matched || (draft.copiedAt && draft.cadence === 'daily')) && (
              <p className="text-xs text-muted-foreground">No daily run verified yet.</p>
            )
          )}
        </div>
      </div>
      {readFailed && (
        <Button variant="ghost" disabled={progress.isFetching} onClick={() => void progress.refetch()}>
          Retry
        </Button>
      )}
      {example && (
        <Button variant="ghost" className="text-primary" onClick={() => navigate(example)}>
          Open record
        </Button>
      )}
      <Button variant="ghost" className="text-primary" onClick={() => openOnboarding()}>
        {draft.matched || draft.copiedAt
          ? 'View details'
          : draft.skipped
            ? 'Choose sources'
            : 'Resume setup'}{' '}
        <ArrowRight size={15} />
      </Button>
      <Button size="sm" variant="ghost" aria-label="Dismiss setup progress" onClick={dismiss}>
        <X size={15} />
      </Button>
    </section>
  )
}
