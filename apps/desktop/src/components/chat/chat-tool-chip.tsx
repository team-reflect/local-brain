import type { ReactNode } from 'react'
import { Calendar, FolderOpen, ListTodo, PencilLine, Search, TextSearch } from 'lucide-react'
import { cn } from '../../lib/utils'
import type { ChatSource } from './chat-sources'
import {
  isToolPartInterrupted,
  isToolPartPending,
  toolNameFromPart,
  type ToolApprovalResponse,
  type ToolPart,
} from './chat-tool-state'
import { ChatToolSources } from './chat-tool-sources'
import { ChatWriteToolChip, isWriteToolName } from './chat-write-tool-chip'

export {
  isToolPartAwaitingApproval,
  isToolPartInterrupted,
  isToolPartPending,
  messageHasAwaitingToolApproval,
  toolNameFromPart,
} from './chat-tool-state'
export type {
  ToolApprovalResponse,
  ToolPart,
  ToolPartPendingOptions,
} from './chat-tool-state'

/** A small inline spinner — 12 px, no dependency. */
function Spinner(): ReactNode {
  return (
    <span
      aria-hidden
      className="inline-block size-3 animate-spin rounded-full border border-current border-t-transparent"
    />
  )
}

/** Cue-inspired frosted status/research chip: spinner while pending, icon when settled. */
function ChipFrame({
  pending,
  errored = false,
  icon,
  children,
}: {
  pending: boolean
  errored?: boolean
  icon: ReactNode
  children: ReactNode
}): ReactNode {
  return (
    <span
      className={cn(
        'lb-tool-summary inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs leading-tight backdrop-blur-xs',
        errored
          ? 'border-destructive/25 bg-destructive/10 text-destructive'
          : pending
            ? 'border-primary/25 bg-accent/55 text-accent-foreground'
            : 'border-border/75 bg-card/55 text-muted-foreground',
      )}
    >
      {pending ? <Spinner /> : icon}
      <span className="truncate" data-selectable="true">{children}</span>
    </span>
  )
}

function countSuffix(n: number, noun: string): string {
  return ` · ${n} ${noun}${n === 1 ? '' : 's'}`
}

function formatWriteToolLabel(toolName: string): string {
  const spaced = toolName.replace(/_/g, ' ')
  return spaced.length > 0 ? `${spaced[0]?.toUpperCase() ?? ''}${spaced.slice(1)}` : spaced
}

/** Plural, human label for a record-type filter value. Falls back to the raw id. */
const RECORD_TYPE_LABEL: Record<string, string> = {
  interaction: 'interactions',
  interaction_transcript: 'transcripts',
  document: 'documents',
  task: 'tasks',
  person: 'people',
  organization: 'organizations',
  memory: 'memories',
  extracted_fact: 'facts',
  ai_note: 'notes',
  asset: 'files',
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** A short phrase for a query-less browse, e.g. "recent emails, transcripts". */
function browseLabel(input: Record<string, unknown> | undefined): string {
  const kinds = stringArray(input?.['kinds'])
  const types = stringArray(input?.['recordTypes'])
  const nouns = kinds.length > 0 ? kinds : types.map((t) => RECORD_TYPE_LABEL[t] ?? t)
  const noun = nouns.length > 0 ? nouns.join(', ') : 'records'
  const recent = input?.['sort'] === 'recency' || Boolean(input?.['after'])
  return `${recent ? 'recent ' : ''}${noun}`
}

function SearchRecordsChip({
  part,
  settled,
  onOpenSource,
}: {
  part: ToolPart
  settled: boolean
  onOpenSource?: (source: ChatSource) => void
}): ReactNode {
  const pending = isToolPartPending(part, { settled })
  const interrupted = isToolPartInterrupted(part, settled)
  const errored = !pending && part.state === 'output-error'
  const query = String(part.input?.['query'] ?? '').trim()
  const count = typeof part.output?.['count'] === 'number' ? part.output['count'] : null

  return (
    <div className="min-w-0">
      <ChipFrame pending={pending} errored={errored} icon={<Search aria-hidden className="size-3.5" />}>
        {query ? `Searched "${query}"` : `Browsed ${browseLabel(part.input)}`}
        {interrupted ? ' — Stopped' : ''}
        {!pending && !interrupted && count !== null ? countSuffix(count, 'result') : ''}
        {errored ? ` — ${part.errorText ?? 'error'}` : ''}
      </ChipFrame>
      <ChatToolSources part={part} {...(onOpenSource ? { onOpenSource } : {})} />
    </div>
  )
}

function GetRecordsChip({
  part,
  settled,
  onOpenSource,
}: {
  part: ToolPart
  settled: boolean
  onOpenSource?: (source: ChatSource) => void
}): ReactNode {
  const pending = isToolPartPending(part, { settled })
  const interrupted = isToolPartInterrupted(part, settled)
  const errored = !pending && part.state === 'output-error'
  const count = typeof part.output?.['count'] === 'number' ? part.output['count'] : null

  return (
    <div className="min-w-0">
      <ChipFrame pending={pending} errored={errored} icon={<TextSearch aria-hidden className="size-3.5" />}>
        Loaded records
        {interrupted ? ' — Stopped' : ''}
        {!pending && !interrupted && count !== null ? countSuffix(count, 'record') : ''}
        {errored ? ` — ${part.errorText ?? 'error'}` : ''}
      </ChipFrame>
      <ChatToolSources part={part} {...(onOpenSource ? { onOpenSource } : {})} />
    </div>
  )
}

function ListTasksChip({
  part,
  settled,
  onOpenSource,
}: {
  part: ToolPart
  settled: boolean
  onOpenSource?: (source: ChatSource) => void
}): ReactNode {
  const pending = isToolPartPending(part, { settled })
  const interrupted = isToolPartInterrupted(part, settled)
  const errored = !pending && part.state === 'output-error'
  const statuses = stringArray(part.input?.['statuses'])
  const count = typeof part.output?.['count'] === 'number' ? part.output['count'] : null

  return (
    <div className="min-w-0">
      <ChipFrame pending={pending} errored={errored} icon={<ListTodo aria-hidden className="size-3.5" />}>
        {statuses.length > 0 ? `Listed ${statuses.join(', ')} tasks` : 'Listed tasks'}
        {interrupted ? ' — Stopped' : ''}
        {!pending && !interrupted && count !== null ? countSuffix(count, 'task') : ''}
        {errored ? ` — ${part.errorText ?? 'error'}` : ''}
      </ChipFrame>
      <ChatToolSources part={part} {...(onOpenSource ? { onOpenSource } : {})} />
    </div>
  )
}

function ListProjectsChip({
  part,
  settled,
  onOpenSource,
}: {
  part: ToolPart
  settled: boolean
  onOpenSource?: (source: ChatSource) => void
}): ReactNode {
  const pending = isToolPartPending(part, { settled })
  const interrupted = isToolPartInterrupted(part, settled)
  const errored = !pending && part.state === 'output-error'
  const statusFilter = part.input?.['status'] ? String(part.input['status']) : null
  const count = typeof part.output?.['count'] === 'number' ? part.output['count'] : null

  return (
    <div className="min-w-0">
      <ChipFrame pending={pending} errored={errored} icon={<FolderOpen aria-hidden className="size-3.5" />}>
        {statusFilter ? `Listed ${statusFilter} projects` : 'Listed projects'}
        {interrupted ? ' — Stopped' : ''}
        {!pending && !interrupted && count !== null ? countSuffix(count, 'project') : ''}
        {errored ? ` — ${part.errorText ?? 'error'}` : ''}
      </ChipFrame>
      <ChatToolSources part={part} {...(onOpenSource ? { onOpenSource } : {})} />
    </div>
  )
}

function calendarSourceLabel(source: unknown): string | null {
  if (source === 'eventkit') return 'Apple Calendar'
  if (source === 'database') return 'Local Brain'
  return null
}

function GetCalendarEventsChip({
  part,
  settled,
  onOpenSource,
}: {
  part: ToolPart
  settled: boolean
  onOpenSource?: (source: ChatSource) => void
}): ReactNode {
  const pending = isToolPartPending(part, { settled })
  const interrupted = isToolPartInterrupted(part, settled)
  const errored = !pending && part.state === 'output-error'
  const query = String(part.input?.['query'] ?? '').trim()
  const count = typeof part.output?.['count'] === 'number' ? part.output['count'] : null
  const sourceLabel = calendarSourceLabel(part.output?.['calendarSource'])

  return (
    <div className="min-w-0">
      <ChipFrame pending={pending} errored={errored} icon={<Calendar aria-hidden className="size-3.5" />}>
        {query ? `Checked calendar for "${query}"` : 'Checked calendar'}
        {interrupted ? ' — Stopped' : ''}
        {!pending && !interrupted && !errored && count !== null ? countSuffix(count, 'event') : ''}
        {!pending && !interrupted && !errored && sourceLabel ? ` · ${sourceLabel}` : ''}
        {errored ? ` — ${part.errorText ?? 'error'}` : ''}
      </ChipFrame>
      <ChatToolSources part={part} {...(onOpenSource ? { onOpenSource } : {})} />
    </div>
  )
}

interface ChatToolChipProps {
  part: ToolPart
  /** True once the assistant turn is no longer actively streaming. Approvals wait for it. */
  settled?: boolean
  onApprovalResponse?: (response: ToolApprovalResponse) => void | PromiseLike<void>
  onOpenSource?: (source: ChatSource) => void
}

/**
 * Compact transparent chip for one tool call/result. Spinner while pending,
 * icon + label + count when settled. Survives reload via persisted UIMessage
 * JSON — reading only `type`, `state`, `input`, `output`, and `errorText`.
 */
export function ChatToolChip({
  part,
  settled = false,
  onApprovalResponse,
  onOpenSource,
}: ChatToolChipProps): ReactNode {
  const toolName = toolNameFromPart(part)

  switch (toolName) {
    case 'search_records':
    case 'browse_records':
      return (
        <SearchRecordsChip
          part={part}
          settled={settled}
          {...(onOpenSource ? { onOpenSource } : {})}
        />
      )
    case 'get_records':
      return (
        <GetRecordsChip
          part={part}
          settled={settled}
          {...(onOpenSource ? { onOpenSource } : {})}
        />
      )
    case 'list_tasks':
      return (
        <ListTasksChip
          part={part}
          settled={settled}
          {...(onOpenSource ? { onOpenSource } : {})}
        />
      )
    case 'list_projects':
      return (
        <ListProjectsChip
          part={part}
          settled={settled}
          {...(onOpenSource ? { onOpenSource } : {})}
        />
      )
    case 'get_calendar_events':
      return (
        <GetCalendarEventsChip
          part={part}
          settled={settled}
          {...(onOpenSource ? { onOpenSource } : {})}
        />
      )
    default:
      if (isWriteToolName(toolName)) {
        if (isToolPartInterrupted(part, settled)) {
          return (
            <ChipFrame pending={false} icon={<PencilLine aria-hidden className="size-3.5" />}>
              {formatWriteToolLabel(toolName)} — Stopped
            </ChipFrame>
          )
        }
        return (
          <ChatWriteToolChip
            part={part}
            toolName={toolName}
            settled={settled}
            {...(onApprovalResponse ? { onApprovalResponse } : {})}
          />
        )
      } {
        const pending = isToolPartPending(part, { settled })
        const interrupted = isToolPartInterrupted(part, settled)
        return (
          <ChipFrame pending={pending} icon={<Search aria-hidden className="size-3.5" />}>
            {toolName.replace(/_/g, ' ')}
            {interrupted ? ' — Stopped' : ''}
            {!pending && part.state === 'output-error' ? ` — ${part.errorText ?? 'error'}` : ''}
          </ChipFrame>
        )
      }
  }
}
