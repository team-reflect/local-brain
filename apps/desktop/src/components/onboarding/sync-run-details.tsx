import { useState, type ReactNode } from 'react'
import { CheckCircle2, ChevronRight, Clock3, TriangleAlert, X } from 'lucide-react'
import { syncRunState, type SyncRunReport } from '@local-brain/core'
import { cn } from '../../lib/utils'
import { Button } from '../button'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '../ui/dialog'

const states = {
  overdue: 'Daily report overdue',
  failed: 'Daily sync failed',
  partial: 'Partial daily sync',
  complete: 'Daily sync complete',
}

/** Keep agent-reported coverage distinct from database activity and scheduler status. */
export function SyncRunDetails({
  report,
  isError,
  emptyMessage,
}: {
  report: SyncRunReport | null | undefined
  isError?: boolean
  emptyMessage?: string | null
}): ReactNode {
  const state = report && syncRunState(report, Date.now())
  const finished = report && new Date(report.finishedAt).toLocaleString()
  return (
    <>
      <div aria-live="polite" aria-atomic="true">
        {isError && <p>Couldn’t read the latest sync report.</p>}
        {!isError && !report && emptyMessage && <p>{emptyMessage}</p>}
        {state && <span className="sr-only">{states[state]} · {finished}</span>}
      </div>
      {report && state && finished && (
        <SyncRunDialog report={report} state={state} finished={finished} />
      )}
    </>
  )
}

function SyncRunDialog({
  report,
  state,
  finished,
}: {
  report: SyncRunReport
  state: keyof typeof states
  finished: string
}): ReactNode {
  const [open, setOpen] = useState(false)
  const overdue = state === 'overdue'

  const next = report.nextRunAt && new Date(report.nextRunAt).toLocaleString()
  const StatusIcon = overdue ? Clock3 : state === 'complete' ? CheckCircle2 : TriangleAlert
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" className="-ml-2.5">
          <StatusIcon
            size={15}
            aria-hidden
            className={
              state === 'complete' ? 'text-emerald-600' : 'text-amber-600 dark:text-amber-400'
            }
          />
          {states[state]} · {finished} <ChevronRight size={14} aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent placement="center" className="w-[460px] gap-4 overflow-y-auto p-6">
        <div className="flex items-center justify-between">
          <DialogTitle className="text-xl">{states[state]}</DialogTitle>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Close daily report"
            onClick={() => setOpen(false)}
          >
            <X size={17} />
          </Button>
        </div>
        <DialogDescription className="text-sm">
          {overdue
            ? `No new report arrived after the run expected at ${next}. These are the last reported results, from ${finished}.`
            : `Reported by your assistant at ${finished}.${next ? ` Next run expected at ${next}.` : ''}`}
        </DialogDescription>
        <ul
          className="divide-y divide-border rounded-xl border border-border px-3"
          aria-label="Reported sources"
        >
          {report.sources.map((source, i) => {
            const ok = source.status === 'ok'
            const Icon = overdue ? Clock3 : ok ? CheckCircle2 : TriangleAlert
            return (
              <li key={i} className="flex items-center gap-3 py-3">
                <div className="min-w-0 flex-1 wrap-anywhere">
                  <div className="font-medium">
                    {source.name} · {source.status}
                  </div>
                  <p className="text-xs text-muted-foreground">{source.detail}</p>
                </div>
                <Icon
                  size={17}
                  aria-hidden
                  className={cn(
                    'shrink-0',
                    ok && !overdue ? 'text-emerald-600' : 'text-amber-600 dark:text-amber-400',
                  )}
                />
              </li>
            )
          })}
        </ul>
        <p className="text-xs text-muted-foreground">
          Task review {report.taskAudit ? 'passed' : 'incomplete'} · Brief{' '}
          {report.briefReadBack ? 'verified' : 'unverified'}
        </p>
        {state !== 'complete' && (
          <p className="text-sm">
            {overdue
              ? 'Check the schedule and last run in your assistant before retrying.'
              : 'Check the affected accounts and permissions in the app that ran the task. Retry from the last successful check.'}
          </p>
        )}
        <Button className="self-end" variant="primary" onClick={() => setOpen(false)}>
          Done
        </Button>
      </DialogContent>
    </Dialog>
  )
}
