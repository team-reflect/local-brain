import { useState, type FormEvent, type ReactNode } from 'react'
import type { ChatConversation } from '@local-brain/core'
import { errorMessage } from '../../lib/utils'
import { Alert } from '../alert'
import { Button } from '../button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Input } from '../ui/input'

/** Modal dialog for renaming an Ask conversation thread. */
export function ThreadRenameDialog({
  target,
  renaming,
  onClose,
  onRename,
}: {
  target: ChatConversation | null
  renaming: boolean
  onClose: () => void
  onRename?: (id: string, title: string) => Promise<void>
}): ReactNode {
  const [value, setValue] = useState(target?.title ?? '')
  const [lastTargetId, setLastTargetId] = useState<string | null>(target?.id ?? null)
  const [error, setError] = useState<string | null>(null)

  if ((target?.id ?? null) !== lastTargetId) {
    setLastTargetId(target?.id ?? null)
    setValue(target?.title ?? '')
    setError(null)
  }

  async function confirmRename(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (!target || !onRename) return
    const trimmed = value.trim()
    if (!trimmed) {
      setError('Title cannot be empty.')
      return
    }
    setError(null)
    try {
      await onRename(target.id, trimmed)
      onClose()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (renaming) return
        if (!open) onClose()
      }}
    >
      <DialogContent className="w-[26rem]" aria-label="Rename thread">
        <DialogTitle className="border-b border-border px-4 py-2.5">Rename thread</DialogTitle>
        <form onSubmit={(event) => void confirmRename(event)}>
          <div className="flex flex-col gap-3 px-4 py-3">
            {error ? <Alert variant="error">{error}</Alert> : null}
            <DialogDescription>Give this thread a concise name.</DialogDescription>
            <Input
              type="text"
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              value={value}
              onChange={(event) => setValue(event.target.value)}
              aria-label="Thread title"
              placeholder="Thread title…"
            />
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
            <Button type="button" variant="ghost" onClick={onClose} disabled={renaming}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={renaming || !value.trim()}>
              Save
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
