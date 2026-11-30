import type { ReactNode } from 'react'
import { FileText, MessageSquare } from 'lucide-react'
import type { Citation } from '@local-brain/core'
import { useInspector, type InspectorTarget } from './inspector-sheet'
import { Section } from './section'

function inspectorTargetForCitation(citation: Citation): InspectorTarget | null {
  if (citation.sourceType === 'document' || citation.sourceType === 'interaction') {
    return { kind: citation.sourceType, id: citation.sourceId }
  }
  return null
}

/**
 * A citation list: the evidence (quoted chunks of documents/interactions) that
 * grounds a fact or an automation's claim. Clicking a citation pill opens the
 * cited record in the slide-over inspector sheet so the user keeps their place.
 */
export function CitationList({
  title = 'Citations',
  citations,
  onRemove,
}: {
  title?: string
  citations: Citation[]
  /** When supplied, each citation gains a control to remove a wrong evidence ref. */
  onRemove?: ((citation: Citation) => void) | undefined
}): ReactNode {
  const { openInspector } = useInspector()
  if (citations.length === 0) return null

  return (
    <Section title={title}>
      <ul className="flex flex-col gap-2">
        {citations.map((citation) => {
          const target = inspectorTargetForCitation(citation)
          const SourceIcon = citation.sourceType === 'document' ? FileText : MessageSquare
          return (
            <li
              key={citation.id}
              className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
            >
              <p className="border-l-2 border-primary/40 pl-2.5 text-foreground">
                “{citation.quote}”
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                {target ? (
                  <button
                    type="button"
                    onClick={() => openInspector(target)}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-secondary/60 px-2.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <SourceIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                    <span className="truncate">
                      {citation.sourceTitle ?? citation.sourceType}
                    </span>
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-secondary/40 px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {citation.sourceTitle ?? citation.sourceType}
                  </span>
                )}
                <div className="flex items-center gap-2">
                  {citation.note ? (
                    <span className="text-[11px] text-muted-foreground">{citation.note}</span>
                  ) : null}
                  {onRemove ? (
                    <button
                      type="button"
                      aria-label="Remove citation"
                      title="Remove citation"
                      onClick={() => onRemove(citation)}
                      className="text-[11px] text-muted-foreground hover:text-destructive"
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              </div>
            </li>
          )
        })}
      </ul>
    </Section>
  )
}
