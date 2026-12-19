import type { ReactNode } from 'react'
import { ArrowUpRight, CalendarDays, Clock, Folder, UsersRound } from 'lucide-react'

/** Questions shown below the composer on a new thread. */
export const ASK_STARTER_PROMPTS = [
  { icon: CalendarDays, prompt: "What's on my calendar this week?" },
  { icon: Folder, prompt: 'Summarize my active projects' },
  { icon: Clock, prompt: 'What am I waiting on?' },
  { icon: UsersRound, prompt: 'Who have I been in touch with recently?' },
]

/** Submit a suggested question through the normal chat flow. */
export function ChatStarters({
  disabled,
  onSelect,
}: {
  disabled: boolean
  onSelect: (prompt: string) => void
}): ReactNode {
  return (
    <div className="mx-2 mt-5">
      {ASK_STARTER_PROMPTS.map(({ icon: Icon, prompt }) => (
        <button
          key={prompt}
          type="button"
          disabled={disabled}
          onClick={() => onSelect(prompt)}
          className="flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-[15px] font-[455] hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <Icon aria-hidden className="size-[19px] shrink-0 text-primary" />
          <span className="flex flex-1 items-center justify-between gap-3 self-stretch border-b border-border/65 py-2 [button:last-child_&]:border-0">
            {prompt}
            <ArrowUpRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          </span>
        </button>
      ))}
    </div>
  )
}
