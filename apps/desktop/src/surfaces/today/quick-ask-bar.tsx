import { useState, type FormEvent, type ReactNode } from 'react'
import { Sparkles } from 'lucide-react'
import { Input } from '../../components/ui/input'
import { keycapClass } from '../../lib/ui'

/** Inline Ask input in the Today header that routes directly to Chat via typed `Route`. */
export function QuickAskBar({ onAsk }: { onAsk: (query: string) => void }): ReactNode {
  const [quickAsk, setQuickAsk] = useState('')

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const query = quickAsk.trim()
    if (!query) return
    setQuickAsk('')
    onAsk(query)
  }

  return (
    <form onSubmit={handleSubmit} className="flex w-full items-center gap-2 md:max-w-md">
      <div className="relative flex min-w-0 flex-1 items-center">
        <Sparkles aria-hidden className="pointer-events-none absolute left-3 size-3.5 text-primary/80" />
        <Input
          type="text"
          value={quickAsk}
          onChange={(event) => setQuickAsk(event.currentTarget.value)}
          aria-label="Ask your brain"
          placeholder="Ask your brain anything…"
          className="lb-glass-input h-9 rounded-xl pr-9 pl-8 text-sm outline-none transition-[border-color,box-shadow,background-color]"
        />
        <button
          type="submit"
          aria-label="Ask"
          disabled={!quickAsk.trim()}
          className="absolute right-2 inline-flex cursor-default select-none items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
        >
          <kbd className={keycapClass}>↵</kbd>
        </button>
      </div>
    </form>
  )
}
