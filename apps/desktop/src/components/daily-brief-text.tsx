import { useMemo, useState, type ReactNode } from 'react'
import {
  Building2, ChevronDown, ChevronRight, FileText, Folder, Link2, MessageSquare, SquareCheckBig, User,
} from 'lucide-react'
import { briefNarrative, type Task } from '@local-brain/core'
import { useBriefSourceTitles } from '../lib/queries/daily-brief'
import { ChatMarkdown } from './chat/chat-markdown'
import { useInspector } from './inspector-sheet'

const icons = {
  task: SquareCheckBig,
  interaction: MessageSquare,
  document: FileText,
  project: Folder,
  person: User,
  organization: Building2,
}

/** Show one short reading view with inspectable evidence or a longer saved original. */
export function DailyBriefText({
  content,
  tasks,
}: {
  content: string
  tasks: readonly Task[] | undefined
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const { openInspector } = useInspector()
  const brief = useMemo(() => briefNarrative(content, tasks), [content, tasks])
  const titles = useBriefSourceTitles(brief.sources)
  const sources = brief.sources.flatMap((ref) => {
    const key = `${ref.kind}:${ref.id}`
    const title = ref.kind === 'task'
      ? tasks?.find((task) => task.id === ref.id)?.title
      : titles.data?.[key]
    return title ? [{ ref, title, key }] : []
  })

  return (
    <div className="flex flex-col gap-2">
      {brief.text && !(expanded && brief.details) ? (
        <ChatMarkdown
          text={brief.text}
          className="lb-prose text-[15px] tracking-[-0.012em] [&_p]:my-0 [&_p]:leading-[1.55] [&_p+p]:mt-2"
        />
      ) : null}
      {brief.details || sources.length > 0 ? (
        <div className="text-xs text-muted-foreground">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="group flex min-h-6 items-center gap-1.5 rounded font-medium hover:text-foreground"
          >
            {brief.details ? <FileText aria-hidden size={14} /> : <Link2 aria-hidden size={14} />}
            {brief.details
              ? 'Full brief'
              : `${sources.length} ${sources.length === 1 ? 'source' : 'sources'}`}
            <ChevronDown aria-hidden className="size-3 group-aria-expanded:rotate-180" />
          </button>
          {expanded && brief.details ? (
            <ChatMarkdown text={brief.details} className="lb-prose mt-2 text-sm" />
          ) : expanded ? (
            <ul className="mt-1.5 divide-y divide-border/75 border-l-2 border-primary/15 pl-3">
              {sources.map(({ ref, title, key }) => {
                const Icon = icons[ref.kind]
                return (
                  <li key={key}>
                    <button
                      type="button"
                      className="flex min-h-9 w-full items-center gap-2 rounded py-1 text-left hover:text-primary"
                      onClick={() => openInspector(ref)}
                    >
                      <Icon aria-hidden className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{title}</span>
                      <ChevronRight aria-hidden className="size-3.5 shrink-0" />
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
      {titles.isError ? (
        <button
          type="button"
          className="self-start text-xs text-primary"
          onClick={() => void titles.refetch()}
        >
          Couldn’t load sources. Retry
        </button>
      ) : null}
    </div>
  )
}
