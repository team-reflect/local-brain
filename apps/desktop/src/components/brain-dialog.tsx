import { useRef, useState, type ReactNode } from 'react'
import { isAppError, type BrainInfo } from '@local-brain/core'
import { sectionLabel } from '../lib/ui'
import { useCreateBrain, useOpenBrain } from '../lib/queries'
import { pickBrainToCreate, pickBrainToOpen } from '../lib/native-dialog'
import { Alert } from './alert'
import { Button } from './button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'

export type BrainDialogMode = 'create' | 'open'

/**
 * Create a new brain, or open an existing one. The primary affordance is the
 * native OS directory dialog (via `@tauri-apps/plugin-dialog`): "Browse…"
 * picks the folder that contains `brain.sqlite`, `assets/`, and support files.
 * The path field stays editable as a validated fallback (and to show the chosen
 * path) — Rust validates either way.
 */
export function BrainDialog({
  open,
  mode,
  onClose,
  onSwitched,
  suggestedParent,
}: {
  open: boolean
  mode: BrainDialogMode
  onClose: () => void
  suggestedParent?: string | null
  onSwitched?: (brain: BrainInfo) => void
}): ReactNode {
  const createBrain = useCreateBrain()
  const openBrain = useOpenBrain()
  const [rootPath, setRootPath] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // A repeated Enter can arrive before `busy` has re-rendered.
  const submittingRef = useRef(false)

  // Reset whenever the dialog (re)opens for a (new) mode. Radix handles focus
  // trapping and restore; we steer initial focus to the path field below.
  const [openedFor, setOpenedFor] = useState<BrainDialogMode | null>(null)
  if (open && openedFor !== mode) {
    setOpenedFor(mode)
    setRootPath(null)
    setName(mode === 'create' && suggestedParent ? 'Personal' : '')
    setError(null)
  } else if (!open && openedFor !== null) {
    setOpenedFor(null)
  }

  const busy = createBrain.isPending || openBrain.isPending
  const isCreate = mode === 'create'

  const safeName = name.trim().replace(/[\\/:]/g, '-')
  const suggestedPath =
    isCreate && suggestedParent && safeName && !/^\.+$/.test(safeName)
      ? `${suggestedParent}/${safeName}`
      : ''

  async function browse(): Promise<void> {
    setError(null)
    try {
      const chosen = isCreate ? await pickBrainToCreate() : await pickBrainToOpen()
      if (chosen) setRootPath(chosen)
    } catch {
      setError('Could not open the folder picker — enter the path manually instead.')
    }
  }

  async function submit(): Promise<void> {
    if (submittingRef.current) return
    setError(null)
    const target = (rootPath ?? suggestedPath).trim()
    if (!target) {
      setError('Enter a path to the brain folder.')
      return
    }
    submittingRef.current = true
    try {
      const trimmedName = name.trim()
      const brain = isCreate
        ? await createBrain.mutateAsync(
            trimmedName ? { rootPath: target, name: trimmedName } : { rootPath: target },
          )
        : await openBrain.mutateAsync(target)
      onSwitched?.(brain)
      onClose()
    } catch (err) {
      setError(
        isAppError(err) ? err.message : `Could not ${isCreate ? 'create' : 'open'} the brain.`,
      )
    } finally {
      submittingRef.current = false
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // The brain switches as soon as this settles, so it can't be called off.
        if (!next && !busy) onClose()
      }}
    >
      <DialogContent
        className="w-[32rem]"
        aria-label={isCreate ? 'New brain' : 'Open another brain'}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          inputRef.current?.focus()
        }}
      >
        <DialogTitle className="border-b border-border px-4 py-2.5">
          {isCreate ? 'New brain' : 'Open another brain'}
        </DialogTitle>
        <div className="flex flex-col gap-3 px-4 py-3">
          {error ? <Alert variant="error">{error}</Alert> : null}
          <p className="text-xs text-muted-foreground">
            {isCreate
              ? 'Choose an empty folder or enter a new folder path. Local Brain keeps your records and files there.'
              : 'Choose the folder containing your brain. An empty folder starts a new brain.'}
          </p>
          {isCreate ? (
            <label className="flex flex-col gap-1">
              <span className={sectionLabel}>Name (optional)</span>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Work brain"
              />
            </label>
          ) : null}
          <label className="flex flex-col gap-1">
            <span className={sectionLabel}>Brain folder</span>
            <div className="flex items-center gap-2">
              <Input
                ref={inputRef}
                value={rootPath ?? suggestedPath}
                onChange={(event) => setRootPath(event.target.value)}
                placeholder="/Users/you/Brains/Work"
                spellCheck={false}
                className="flex-1 font-mono text-xs"
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void submit()
                }}
              />
              <Button variant="secondary" onClick={() => void browse()}>
                Browse…
              </Button>
            </div>
          </label>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            {isCreate ? 'Create brain' : 'Open brain'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
