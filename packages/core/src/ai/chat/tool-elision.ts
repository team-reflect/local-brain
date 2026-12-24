import type { ModelMessage, ToolResultPart } from 'ai'
import { filterMessageParts, type ContentPart } from './token-estimate'

const DISCOVERY_TOOL_NAMES = new Set(['search_records', 'browse_records'])

/** Explicit replacement persisted in model history when a raw tool result is removed. */
export const ELIDED_CHAT_TOOL_RESULT = '[Old tool result elided to fit the context window.]'
/** Replacement sent when a detail read supersedes this turn's discovery candidates. */
export const ELIDED_CHAT_DISCOVERY_RESULT =
  '[Search candidates elided after bounded record details were loaded.]'

export function isElidedToolResult(part: ContentPart): boolean {
  return (
    part.type === 'tool-result' &&
    part.output.type === 'text' &&
    (part.output.value === ELIDED_CHAT_TOOL_RESULT ||
      part.output.value === ELIDED_CHAT_DISCOVERY_RESULT)
  )
}

/** A tool result whose raw payload is still present. */
function isLiveToolResult(part: ContentPart): part is ToolResultPart {
  return part.type === 'tool-result' && !isElidedToolResult(part)
}

function elidedResult(part: ToolResultPart, marker = ELIDED_CHAT_TOOL_RESULT): ToolResultPart {
  return { ...part, output: { type: 'text', value: marker } }
}

/** Elide the result at `partIndex` without widening the `ModelMessage` union. */
function withElidedResult(message: ModelMessage, partIndex: number): ModelMessage {
  switch (message.role) {
    case 'tool':
      return {
        ...message,
        content: message.content.map((part, index) =>
          index === partIndex && part.type === 'tool-result' ? elidedResult(part) : part,
        ),
      }
    case 'assistant':
      if (typeof message.content === 'string') return message
      return {
        ...message,
        content: message.content.map((part, index) =>
          index === partIndex && part.type === 'tool-result' ? elidedResult(part) : part,
        ),
      }
    case 'user':
    case 'system':
      return message
  }
}

export function hasToolResult(messages: readonly ModelMessage[]): boolean {
  return messages.some(
    (message) => message.role === 'tool' && message.content.some(isLiveToolResult),
  )
}

export function elideToolResults(message: ModelMessage): ModelMessage {
  if (message.role !== 'tool') return message
  return {
    ...message,
    content: message.content.map((part) =>
      part.type === 'tool-result' ? elidedResult(part) : part,
    ),
  }
}

function hasLoadedRecords(part: ContentPart): boolean {
  if (
    part.type !== 'tool-result' ||
    part.toolName !== 'get_records' ||
    part.output.type !== 'json'
  ) {
    return false
  }
  const value: unknown = part.output.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const records = (value as Record<string, unknown>)['records']
  return (
    Array.isArray(records) &&
    records.some(
      (record) =>
        typeof record === 'object' &&
        record !== null &&
        !Array.isArray(record) &&
        (record as Record<string, unknown>)['found'] === true,
    )
  )
}

/** Keep only the newest few bulky results when one live turn itself grows too large. */
export function elideOldestToolResults(
  messages: readonly ModelMessage[],
  keepNewest: number,
): ModelMessage[] {
  const kept = new Set<ContentPart>()
  let remaining = keepNewest
  for (let messageIndex = messages.length - 1; messageIndex >= 0 && remaining > 0; messageIndex -= 1) {
    const message = messages[messageIndex]
    if (message?.role !== 'tool') continue
    for (let partIndex = message.content.length - 1; partIndex >= 0 && remaining > 0; partIndex -= 1) {
      const part = message.content[partIndex]
      if (part && isLiveToolResult(part)) {
        kept.add(part)
        remaining -= 1
      }
    }
  }

  return messages.map((message) => {
    if (message.role !== 'tool') return message
    return {
      ...message,
      content: message.content.map((part) =>
        isLiveToolResult(part) && !kept.has(part) ? elidedResult(part) : part,
      ),
    }
  })
}

/**
 * Once bounded record details are available, earlier discovery candidates have
 * served their purpose. Keep the call/result pairing for provider validity and
 * the local UI trace, but do not resend those large candidate lists to the
 * model during synthesis or later detail rounds in the same turn.
 */
export function elideDiscoveryResultsBeforeRecordDetails(
  messages: readonly ModelMessage[],
): { messages: ModelMessage[]; changed: boolean } {
  let latestDetailsMessageIndex: number | null = null
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]
    if (!message || message.role !== 'tool') continue
    for (const part of message.content) {
      if (part && hasLoadedRecords(part) && !isElidedToolResult(part)) {
        latestDetailsMessageIndex = messageIndex
      }
    }
  }
  if (latestDetailsMessageIndex === null) {
    return { messages: [...messages], changed: false }
  }

  let changed = false
  const compacted = messages.map((message, messageIndex): ModelMessage => {
    // All results in one tool message belong to the same parallel model step.
    // A same-message discovery result may be the useful fallback when the
    // parallel get_records call is empty, regardless of their part ordering.
    if (message.role !== 'tool' || messageIndex >= latestDetailsMessageIndex) {
      return message
    }
    let messageChanged = false
    const content = message.content.map((part) => {
      if (isLiveToolResult(part) && DISCOVERY_TOOL_NAMES.has(part.toolName)) {
        changed = true
        messageChanged = true
        return elidedResult(part, ELIDED_CHAT_DISCOVERY_RESULT)
      }
      return part
    })
    return messageChanged ? { ...message, content } : message
  })
  return changed ? { messages: compacted, changed: true } : { messages: [...messages], changed: false }
}

/** Elide the earliest non-elided tool result in `messages`, returning its message index and replacement. */
export function findNextToolResultElision(
  messages: readonly ModelMessage[],
): { messageIndex: number; replacement: ModelMessage } | null {
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]
    if (!message || typeof message.content === 'string') continue
    const content: readonly ContentPart[] = message.content
    const partIndex = content.findIndex(isLiveToolResult)
    if (partIndex >= 0) {
      return { messageIndex, replacement: withElidedResult(message, partIndex) }
    }
  }
  return null
}

export function pairedToolCallIds(messages: readonly ModelMessage[]): string[] {
  const calls: string[] = []
  const results = new Set<string>()
  for (const message of messages) {
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type === 'tool-call' && !calls.includes(part.toolCallId)) {
        calls.push(part.toolCallId)
      }
      if (part.type === 'tool-result') results.add(part.toolCallId)
    }
  }
  return calls.filter((toolCallId) => results.has(toolCallId))
}

/**
 * Strip a paired tool call, its result, and any matching approval request /
 * approval response parts so no dangling approval or tool references remain.
 */
export function stripToolExchangeParts(
  messages: readonly ModelMessage[],
  toolCallId: string,
): ModelMessage[] {
  const removedApprovalIds = new Set<string>()
  for (const message of messages) {
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type === 'tool-approval-request' && part.toolCallId === toolCallId) {
        removedApprovalIds.add(part.approvalId)
      }
    }
  }

  return messages.map((message) =>
    filterMessageParts(message, (part) => {
      if (part.type === 'tool-call' || part.type === 'tool-result') {
        return part.toolCallId !== toolCallId
      }
      if (part.type === 'tool-approval-request') {
        return part.toolCallId !== toolCallId
      }
      if (part.type === 'tool-approval-response') {
        return !removedApprovalIds.has(part.approvalId)
      }
      return true
    }),
  )
}
