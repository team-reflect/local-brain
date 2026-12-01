import { useState, type ReactNode } from 'react'
import type { ChatConversation } from '@local-brain/core'
import { errorMessage } from '../../lib/utils'
import { Alert } from '../alert'
import { Button } from '../button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'

/** Modal confirmation dialog for deleting an Ask conversation thread. */
export function ThreadDeleteDialog({
  target,
  deleting,
  onClose,
  onDelete,
}: {
  target: ChatConversation | null
  deleting: boolean
  onClose: () => void
  onDelete: (id: string) => Promise<void>
}): ReactNode {
  const [error, setError] = useState<string | null>(null)
  const [lastTargetId, setLastTargetId] = useState<string | null>(target?.id ?? null)

  if ((target?.id ?? null) !== lastTargetId) {
    setLastTargetId(target?.id ?? null)
    setError(null)
  }

  async function confirmDelete(): Promise<void> {
    if (!target) return
    setError(null)
    try {
      await onDelete(target.id)
      onClose()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (deleting) return
        if (!open) onClose()
      }}
    >
      <DialogContent className="w-[26rem]" aria-label="Delete conversation">
        <DialogTitle className="border-b border-border px-4 py-2.5">
          Delete conversation?
        </DialogTitle>
        <div className="flex flex-col gap-3 px-4 py-3">
          {error ? <Alert variant="error">{error}</Alert> : null}
          <DialogDescription>
            This removes the conversation from your chat history.
          </DialogDescription>
          <p className="truncate rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-card-foreground">
            {target?.title ?? 'Untitled'}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
          <Button variant="ghost" onClick={onClose} disabled={deleting}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={deleting} onClick={() => void confirmDelete()}>
            Delete
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
