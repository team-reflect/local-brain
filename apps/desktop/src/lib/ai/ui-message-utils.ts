import type { ToolUIPart, UIMessage } from 'ai'
import type { ChatMessage } from '@local-brain/core'

/**
 * A generic "part" from a persisted UIMessage. We work with plain JSON records
 * because tool parts are stored and reloaded independently of the SDK types.
 */
export interface ToolPart {
  type: string
  toolCallId?: string
  state?: string
  input?: Record<string, unknown>
  output?: Record<string, unknown>
  approval?: {
    id?: string
    approved?: boolean
  }
  errorText?: string
}

export interface ToolApprovalResponse {
  id: string
  approved: boolean
}

export interface ToolPartPendingOptions {
  /** True once the assistant turn is no longer actively streaming. */
  settled?: boolean
}

/** Narrow an unknown value to a plain object record (excluding null and arrays). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Concatenate all text parts of a {@link UIMessage}. */
export function uiMessageText(message: UIMessage): string {
  return message.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

/** Error text a reloaded assistant turn ended with, or `null` when it did not fail. */
export function uiMessageError(message: UIMessage): string | null {
  const error = isRecord(message.metadata) ? message.metadata['error'] : undefined
  return typeof error === 'string' && error ? error : null
}

/** Clone a {@link UIMessage} into a plain JSON-serializable record for SQLite storage. */
export function uiMessageJson(message: UIMessage): Record<string, unknown> {
  const cloned: unknown = JSON.parse(JSON.stringify(message))
  return isRecord(cloned) ? cloned : {}
}

/** Parse an unknown message part into a {@link ToolPart}, or `null` if it is not a `tool-*` part. */
export function asToolPart(part: unknown): ToolPart | null {
  if (!isRecord(part)) return null
  const type = part['type']
  if (typeof type !== 'string' || !type.startsWith('tool-')) return null

  const toolPart: ToolPart = { type: type as `tool-${string}` }
  if (typeof part['toolCallId'] === 'string') toolPart.toolCallId = part['toolCallId']
  if (typeof part['state'] === 'string') toolPart.state = part['state']
  if (isRecord(part['input'])) toolPart.input = part['input']
  if (isRecord(part['output'])) toolPart.output = part['output']
  if (isRecord(part['approval'])) {
    const approval: { id?: string; approved?: boolean } = {}
    if (typeof part['approval']['id'] === 'string') approval.id = part['approval']['id']
    if (typeof part['approval']['approved'] === 'boolean') {
      approval.approved = part['approval']['approved']
    }
    toolPart.approval = approval
  }
  if (typeof part['errorText'] === 'string') toolPart.errorText = part['errorText']
  return toolPart
}

/** Convert a settled or updated {@link ToolPart} into a typed AI SDK {@link ToolUIPart}. */
export function toToolUIPart(part: ToolPart): ToolUIPart {
  const type: `tool-${string}` = part.type.startsWith('tool-')
    ? (`tool-${part.type.slice(5)}` as const)
    : (`tool-${part.type}` as const)
  const toolCallId = part.toolCallId ?? ''
  const approvalId = part.approval?.id ?? ''
  const input = part.input ?? {}

  switch (part.state) {
    case 'approval-responded':
      return {
        type,
        toolCallId,
        state: 'approval-responded',
        input,
        approval: {
          id: approvalId,
          approved: Boolean(part.approval?.approved),
        },
      }
    case 'output-available':
      return {
        type,
        toolCallId,
        state: 'output-available',
        input,
        output: part.output ?? {},
        ...(part.approval?.id !== undefined && part.approval.approved === true
          ? { approval: { id: part.approval.id, approved: true } }
          : {}),
      }
    case 'output-error':
      return {
        type,
        toolCallId,
        state: 'output-error',
        input,
        errorText: part.errorText ?? 'Tool error',
        ...(part.approval?.id !== undefined && part.approval.approved === true
          ? { approval: { id: part.approval.id, approved: true } }
          : {}),
      }
    case 'output-denied':
      return {
        type,
        toolCallId,
        state: 'output-denied',
        input,
        approval: {
          id: approvalId,
          approved: false,
        },
      }
    case 'approval-requested':
      return {
        type,
        toolCallId,
        state: 'approval-requested',
        input,
        approval: {
          id: approvalId,
        },
      }
    case 'input-streaming':
      return {
        type,
        toolCallId,
        state: 'input-streaming',
        input,
      }
    default:
      return {
        type,
        toolCallId,
        state: 'input-available',
        input,
      }
  }
}

/** Extract the tool name from the part type, e.g. 'tool-search_records' → 'search_records'. */
export function toolNameFromPart(part: ToolPart): string {
  return part.type.startsWith('tool-') ? part.type.slice(5) : part.type
}

/**
 * True while the model is still calling the tool or waiting for its result.
 * When `options.settled` is true, an unfinished tool call is no longer running
 * (the turn finished, errored, or was stopped).
 */
export function isToolPartPending(
  part: ToolPart,
  options?: ToolPartPendingOptions,
): boolean {
  if (options?.settled) return false
  return part.state === 'input-streaming' || part.state === 'input-available'
}

/**
 * True when a tool call remains in a pending state (`input-streaming` or
 * `input-available`) after its assistant turn already settled.
 */
export function isToolPartInterrupted(part: ToolPart, settled: boolean): boolean {
  return settled && isToolPartPending(part)
}

/** True when a write tool is paused on an explicit user approval decision. */
export function isToolPartAwaitingApproval(part: ToolPart): boolean {
  return part.state === 'approval-requested' && typeof part.approval?.id === 'string'
}

/** True when an assistant message contains a tool part awaiting approval. */
export function messageHasAwaitingToolApproval(message: {
  role?: string
  parts?: readonly unknown[]
}): boolean {
  return (
    message.role === 'assistant' &&
    (message.parts ?? []).some((part) => {
      const toolPart = asToolPart(part)
      return toolPart !== null && isToolPartAwaitingApproval(toolPart)
    })
  )
}

function parsePersistedPart(raw: unknown): UIMessage['parts'][number] | null {
  if (!isRecord(raw) || typeof raw['type'] !== 'string') return null
  const type = raw['type']

  if (type === 'text' && typeof raw['text'] === 'string') {
    const state = raw['state'] === 'streaming' || raw['state'] === 'done' ? raw['state'] : undefined
    return state ? { type: 'text', text: raw['text'], state } : { type: 'text', text: raw['text'] }
  }
  if (type === 'reasoning' && typeof raw['text'] === 'string') {
    const state = raw['state'] === 'streaming' || raw['state'] === 'done' ? raw['state'] : undefined
    return state
      ? { type: 'reasoning', text: raw['text'], state }
      : { type: 'reasoning', text: raw['text'] }
  }
  if (type === 'step-start') {
    return { type: 'step-start' }
  }
  if (
    type === 'file' &&
    typeof raw['url'] === 'string' &&
    typeof raw['mediaType'] === 'string'
  ) {
    const filename = typeof raw['filename'] === 'string' ? raw['filename'] : undefined
    return filename !== undefined
      ? { type: 'file', url: raw['url'], mediaType: raw['mediaType'], filename }
      : { type: 'file', url: raw['url'], mediaType: raw['mediaType'] }
  }
  if (type.startsWith('tool-')) {
    const toolPart = asToolPart(raw)
    return toolPart ? toToolUIPart(toolPart) : null
  }
  return null
}

/** Parse a persisted `uiMessageJson` object into a typed {@link UIMessage}, or `null` if invalid. */
export function parsePersistedUiMessage(raw: unknown): UIMessage | null {
  if (!isRecord(raw)) return null
  const id = raw['id']
  const role = raw['role']
  const rawParts = raw['parts']
  if (
    typeof id !== 'string' ||
    (role !== 'system' && role !== 'user' && role !== 'assistant') ||
    !Array.isArray(rawParts)
  ) {
    return null
  }
  const parts: UIMessage['parts'] = []
  for (const item of rawParts) {
    const parsed = parsePersistedPart(item)
    if (parsed) parts.push(parsed)
  }
  return { id, role, parts }
}

/** Convert a persisted SQLite chat message row into an AI SDK UIMessage. */
export function toUiMessage(message: ChatMessage): UIMessage {
  const uiMessage: UIMessage = parsePersistedUiMessage(message.uiMessageJson) ?? {
    id: message.id,
    role: message.role,
    parts: [{ type: 'text', text: message.contentText, state: 'done' }],
  }
  // A turn that failed before streaming already states its error as the reply.
  if (
    message.status !== 'error' ||
    !message.error ||
    message.contentText.includes(message.error)
  ) {
    return uiMessage
  }
  return { ...uiMessage, metadata: { error: message.error } }
}

/** True when a streaming assistant message already has visible text, reasoning, or tool content. */
export function streamingMessageHasContent(message: UIMessage | undefined): boolean {
  if (!message || message.role !== 'assistant') return false
  return message.parts.some((part) => {
    if ((part.type === 'text' || part.type === 'reasoning') && part.text.length > 0) return true
    return asToolPart(part) !== null
  })
}
