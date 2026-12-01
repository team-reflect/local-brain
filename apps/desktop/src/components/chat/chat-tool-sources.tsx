import type { ComponentType, ReactNode } from 'react'
import {
  Building2,
  CheckSquare,
  FileText,
  Folder,
  MessageSquare,
  Paperclip,
  User,
} from 'lucide-react'
import { useInspector, type InspectorTarget } from '../inspector-sheet'
import {
  chatSourceDateLabel,
  chatSourcesFromToolPart,
  chatSourceTypeLabel,
  routeForChatSource,
  type ChatSource,
  type ChatSourceToolPart,
} from './chat-sources'

/** Convert a navigable {@link ChatSource} to an {@link InspectorTarget} when supported. */
export function inspectorTargetForChatSource(source: ChatSource): InspectorTarget | null {
  if (!source.available || !source.navigationRecordType || !source.navigationRecordId) return null
  if (source.navigationRecordType === 'asset') return null
  return {
    kind: source.navigationRecordType,
    id: source.navigationRecordId,
  }
}

function sourceIcon(recordType: string): ComponentType<{ className?: string }> {
  switch (recordType) {
    case 'person':
      return User
    case 'organization':
    case 'organization_profile':
      return Building2
    case 'project':
      return Folder
    case 'task':
      return CheckSquare
    case 'interaction':
    case 'interaction_transcript':
      return MessageSquare
    case 'asset':
      return Paperclip
    default:
      return FileText
  }
}

function SourcePill({
  source,
  onActivate,
}: {
  source: ChatSource
  onActivate: ((source: ChatSource) => void) | null
}): ReactNode {
  const Icon = sourceIcon(source.navigationRecordType ?? source.recordType)
  const title = source.title ?? source.recordRef
  const date = chatSourceDateLabel(source.date)
  const metadata = [chatSourceTypeLabel(source.recordType), date].filter(Boolean).join(' · ')
  const content = (
    <>
      <Icon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      <span className="max-w-[220px] truncate font-medium text-foreground">{title}</span>
      <span className="tabular-nums shrink-0 font-mono text-[10px] text-muted-foreground">
        {source.available ? metadata : 'Unavailable'}
      </span>
    </>
  )

  return (
    <li className="min-w-0 max-w-full">
      {onActivate ? (
        <button
          type="button"
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 py-1 text-left text-xs transition-colors hover:border-primary/40 hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onActivate(source)}
        >
          {content}
        </button>
      ) : (
        <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-secondary/40 px-2.5 py-1 text-xs">
          {content}
        </span>
      )}
    </li>
  )
}

/** Render interactive citation pills extracted from one settled Chat read-tool result. */
export function ChatToolSources({
  part,
  onOpenSource,
}: {
  part: ChatSourceToolPart
  onOpenSource?: (source: ChatSource) => void
}): ReactNode {
  const { openInspector } = useInspector()
  const sources = chatSourcesFromToolPart(part)
  if (sources.length === 0) return null
  const visible = sources.slice(0, 4)
  const remaining = sources.slice(4)

  function resolveHandler(source: ChatSource): ((next: ChatSource) => void) | null {
    const route = routeForChatSource(source)
    if (!route) return null
    if (onOpenSource) return onOpenSource
    const target = inspectorTargetForChatSource(source)
    if (!target) return null
    return () => openInspector(target)
  }

  return (
    <div className="mt-1.5 ml-[18px] max-w-2xl border-l border-primary/25 pl-2.5 text-xs">
      <ul className="flex flex-wrap gap-1.5">
        {visible.map((source) => (
          <SourcePill
            key={source.recordRef}
            source={source}
            onActivate={resolveHandler(source)}
          />
        ))}
      </ul>
      {remaining.length > 0 ? (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground">
            Show {remaining.length} more
          </summary>
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {remaining.map((source) => (
              <SourcePill
                key={source.recordRef}
                source={source}
                onActivate={resolveHandler(source)}
              />
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}
