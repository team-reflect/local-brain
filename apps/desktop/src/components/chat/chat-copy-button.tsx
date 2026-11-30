import { useEffect, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import { Button } from '../button'

interface ChatCopyButtonProps {
  /** The markdown copied to the clipboard when the button is clicked. */
  text: string
}

const COPY_RESET_MS = 1400

/**
 * Copies one settled assistant reply to the clipboard. Swaps the Copy icon to
 * a Check icon briefly as inline confirmation, and resets immediately if the
 * underlying reply text changes.
 */
export function ChatCopyButton({ text }: ChatCopyButtonProps): ReactNode {
  const [isCopied, setIsCopied] = useState(false)

  // Reset the check mark whenever the reply changes underneath it.
  const [appliedText, setAppliedText] = useState(text)
  if (appliedText !== text) {
    setAppliedText(text)
    setIsCopied(false)
  }

  useEffect(() => {
    if (!isCopied) return undefined
    const timeout = window.setTimeout(() => setIsCopied(false), COPY_RESET_MS)
    return () => window.clearTimeout(timeout)
  }, [isCopied])

  const copyReply = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setIsCopied(true)
    } catch {
      // Clipboard writes can fail in restricted contexts; leave the button idle.
    }
  }

  const Icon = isCopied ? Check : Copy

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label="Copy reply"
      title={isCopied ? 'Copied' : 'Copy reply'}
      data-copied={isCopied ? 'true' : undefined}
      onClick={() => void copyReply()}
      className="size-6 rounded-md px-0 text-muted-foreground hover:text-foreground"
    >
      <Icon aria-hidden className="size-3" />
    </Button>
  )
}
