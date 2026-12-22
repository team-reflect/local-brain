import { useCallback, useEffect, useRef, useState } from 'react'
import { copyToClipboard } from '../../lib/onboarding'

const COPIED_RESET_MS = 1500

/** Clipboard state for one copy control. */
export interface CopyFeedback {
  /** True briefly after a successful copy. */
  copied: boolean
  /** The failure message after an unsuccessful copy. */
  error: string | null
  copy: (text: string) => Promise<void>
  /** Clear both messages, for example when the copyable text changes. */
  reset: () => void
}

/** Copy text and report the outcome, showing `failureMessage` when the clipboard refuses. */
export function useCopyFeedback(failureMessage: string): CopyFeedback {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  const reset = useCallback((): void => {
    setCopied(false)
    setError(null)
  }, [])

  const copy = useCallback(
    async (text: string): Promise<void> => {
      setError(null)
      const ok = await copyToClipboard(text)
      if (!ok) {
        setCopied(false)
        setError(failureMessage)
        return
      }
      setCopied(true)
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), COPIED_RESET_MS)
    },
    [failureMessage],
  )

  return { copied, error, copy, reset }
}
