import { useState, type ReactNode } from 'react'
import { Button } from '../button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'

/** Scoped confirmation for the currently visible stale tasks. */
export function StaleTaskActions({
  visibleCount,
  bulkCancelPending,
  onConfirmCancelStale,
}: {
  /** Number of tasks currently visible after applying view and project filters. */
  visibleCount: number
  /** Whether a bulk stale-task cancellation mutation is currently running. */
  bulkCancelPending: boolean
  /** Trigger bulk cancellation of the visible stale tasks; invokes `onSuccess` when complete. */
  onConfirmCancelStale: (onSuccess: () => void) => void
}): ReactNode {
  const [confirmStaleOpen, setConfirmStaleOpen] = useState(false)
  const taskNoun = visibleCount === 1 ? 'task' : 'tasks'

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
        <span className="text-muted-foreground">No due date and no updates in over 30 days.</span>
        <button
          type="button"
          className="rounded text-primary hover:underline disabled:opacity-50"
          disabled={bulkCancelPending}
          onClick={() => setConfirmStaleOpen(true)}
        >
          Cancel all stale
        </button>
      </div>
      <Dialog open={confirmStaleOpen} onOpenChange={setConfirmStaleOpen}>
        <DialogContent className="max-w-md p-5" placement="center">
          <DialogTitle>Cancel stale tasks</DialogTitle>
          <DialogDescription className="mt-1.5 leading-5">
            Mark {visibleCount} stale undated {taskNoun} (no due date and unchanged for over 30
            days) as cancelled? Cancelled tasks stay searchable in the All view.
          </DialogDescription>
          <div className="mt-4 flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={bulkCancelPending}
              onClick={() => setConfirmStaleOpen(false)}
            >
              Keep tasks
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={bulkCancelPending}
              onClick={() => onConfirmCancelStale(() => setConfirmStaleOpen(false))}
            >
              {bulkCancelPending ? 'Cancelling…' : `Cancel ${visibleCount} stale ${taskNoun}`}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
