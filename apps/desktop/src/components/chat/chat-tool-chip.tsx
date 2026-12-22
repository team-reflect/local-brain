import type { ReactNode } from 'react'
import {
  Calendar,
  FolderOpen,
  ListTodo,
  PencilLine,
  Search,
  TextSearch,
  type LucideIcon,
} from 'lucide-react'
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

function calendarSourceLabel(source: unknown): string | null {
  if (source === 'eventkit') return 'Apple Calendar'
  if (source === 'database') return 'Local Brain'
  return null
}

function queryFromInput(part: ToolPart): string {
  return String(part.input?.['query'] ?? '').trim()
}

/** How one read tool's call and result are summarized. */
interface ReadToolSummary {
  icon: LucideIcon
  /** Singular noun for the result count. */
  noun: string
  label: (part: ToolPart) => string
  /** Extra suffix after the count of a successful call. */
  detail?: (part: ToolPart) => string
  /** Drop the count when the call failed. */
  hideCountOnError?: boolean
}

const SEARCH_RECORDS_SUMMARY: ReadToolSummary = {
  icon: Search,
  noun: 'result',
  label: (part) => {
    const query = queryFromInput(part)
    return query ? `Searched "${query}"` : `Browsed ${browseLabel(part.input)}`
  },
}

const READ_TOOL_SUMMARIES = new Map(Object.entries<ReadToolSummary>({
  search_records: SEARCH_RECORDS_SUMMARY,
  browse_records: SEARCH_RECORDS_SUMMARY,
  get_records: { icon: TextSearch, noun: 'record', label: () => 'Loaded records' },
  list_tasks: {
    icon: ListTodo,
    noun: 'task',
    label: (part) => {
      const statuses = stringArray(part.input?.['statuses'])
      return statuses.length > 0 ? `Listed ${statuses.join(', ')} tasks` : 'Listed tasks'
    },
  },
  list_projects: {
    icon: FolderOpen,
    noun: 'project',
    label: (part) =>
      part.input?.['status'] ? `Listed ${String(part.input['status'])} projects` : 'Listed projects',
  },
  get_calendar_events: {
    icon: Calendar,
    noun: 'event',
    label: (part) => {
      const query = queryFromInput(part)
      return query ? `Checked calendar for "${query}"` : 'Checked calendar'
    },
    detail: (part) => {
      const source = calendarSourceLabel(part.output?.['calendarSource'])
      return source ? ` · ${source}` : ''
    },
    hideCountOnError: true,
  },
}))

/** One read-tool call: its summary chip and the sources it returned. */
function ReadToolChip({
  part,
  summary,
  settled,
  onOpenSource,
}: {
  part: ToolPart
  summary: ReadToolSummary
  settled: boolean
  onOpenSource?: ((source: ChatSource) => void) | undefined
}): ReactNode {
  const { icon: Icon, noun, label, detail, hideCountOnError = false } = summary
  const pending = isToolPartPending(part, { settled })
  const interrupted = isToolPartInterrupted(part, settled)
  const errored = !pending && part.state === 'output-error'
  const finished = !pending && !interrupted
  const count = typeof part.output?.['count'] === 'number' ? part.output['count'] : null

  return (
    <div className="min-w-0">
      <ChipFrame pending={pending} errored={errored} icon={<Icon aria-hidden className="size-3.5" />}>
        {label(part)}
        {interrupted ? ' — Stopped' : ''}
        {finished && count !== null && !(errored && hideCountOnError) ? countSuffix(count, noun) : ''}
        {finished && !errored ? detail?.(part) : ''}
        {errored ? ` — ${part.errorText ?? 'error'}` : ''}
      </ChipFrame>
      <ChatToolSources part={part} {...(onOpenSource ? { onOpenSource } : {})} />
    </div>
  )
}

interface ChatToolChipProps {
  part: ToolPart
  /** True once the assistant turn is no longer actively streaming. */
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

  const readSummary = READ_TOOL_SUMMARIES.get(toolName)
  if (readSummary) {
    return (
      <ReadToolChip part={part} summary={readSummary} settled={settled} onOpenSource={onOpenSource} />
    )
  }

  const interrupted = isToolPartInterrupted(part, settled)
  if (isWriteToolName(toolName)) {
    if (interrupted) {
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
        {...(onApprovalResponse ? { onApprovalResponse } : {})}
      />
    )
  }

  // Unknown tools from older or newer transcripts stay neutral, even when they failed.
  const pending = isToolPartPending(part, { settled })
  return (
    <ChipFrame pending={pending} icon={<Search aria-hidden className="size-3.5" />}>
      {toolName.replace(/_/g, ' ')}
      {interrupted ? ' — Stopped' : ''}
      {!pending && part.state === 'output-error' ? ` — ${part.errorText ?? 'error'}` : ''}
    </ChipFrame>
  )
}
