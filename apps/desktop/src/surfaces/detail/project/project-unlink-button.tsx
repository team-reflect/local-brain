import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import type { LinkedRecord } from '@local-brain/core'

/** Reveal the correction action separately from the record's navigation button. */
export function ProjectUnlinkButton({
  record,
  onUnlink,
}: {
  record: LinkedRecord
  onUnlink: (record: LinkedRecord) => void
}): ReactNode {
  return (
    <button
      type="button"
      onClick={() => onUnlink(record)}
      aria-label={`Unlink ${record.title}`}
      title="Unlink from project"
      className="pointer-events-none absolute right-5 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-secondary hover:text-destructive"
    >
      <X aria-hidden size={14} />
    </button>
  )
}
