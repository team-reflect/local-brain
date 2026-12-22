import { useState } from 'react'
import type { LinkedRecord } from '@local-brain/core'

/** Severs a link. Never rejects: an async handler resolves to an error message, or null. */
export type UnlinkHandler = (record: LinkedRecord) => void | Promise<string | null>

/** Run unlinks from a list and keep the latest failure to show beside it. */
export function useUnlinkFeedback(onUnlink: UnlinkHandler | undefined): {
  unlink: ((record: LinkedRecord) => void) | undefined
  error: string | null
} {
  const [error, setError] = useState<string | null>(null)
  if (!onUnlink) return { unlink: undefined, error: null }
  return {
    unlink: (record) => {
      setError(null)
      void Promise.resolve(onUnlink(record)).then((message) => setError(message ?? null))
    },
    error,
  }
}
