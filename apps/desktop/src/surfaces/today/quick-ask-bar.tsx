import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowUp, Sparkles } from 'lucide-react'
import { Input } from '../../components/ui/input'

/** Inline Ask input in the daily brief that routes directly to Chat via typed `Route`. */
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
    <form onSubmit={handleSubmit} className="mt-4 flex w-full items-center">
      <div className="relative flex min-w-0 flex-1 items-center">
        <Sparkles aria-hidden className="pointer-events-none absolute left-3.5 z-1 size-5 text-primary" />
        <Input
          type="text"
          value={quickAsk}
          onChange={(event) => setQuickAsk(event.currentTarget.value)}
          aria-label="Ask your brain"
          placeholder="Ask about your day…"
          className="lb-compose-field h-[45px] rounded-full pr-11 pl-11 text-[15px]"
        />
        <button
          type="submit"
          aria-label="Ask"
          disabled={!quickAsk.trim()}
          className="absolute right-[7px] inline-flex size-[31px] items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors disabled:bg-secondary disabled:text-muted-foreground"
        >
          <ArrowUp aria-hidden size={17} />
        </button>
      </div>
    </form>
  )
}
