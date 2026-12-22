import { z } from 'zod'
import { extractJsonObject } from '@local-brain/core'

export const TOOL_CALL_OPEN = '<tool_call>'
export const TOOL_CALL_CLOSE = '</tool_call>'

export type ParsedStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: string }

export interface ToolCallStreamFlushResult {
  incompleteToolCall: boolean
}

export interface ToolCallStreamParser {
  push(chunk: string): void
  flush(): ToolCallStreamFlushResult
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const toolCallEnvelopeSchema = z.object({
  name: z.string().min(1),
  arguments: z.unknown().optional(),
  input: z.unknown().optional(),
})

function parseToolCallPayload(
  rawPayload: string,
  allowedToolNames: ReadonlySet<string>,
): { toolName: string; input: string } | null {
  const trimmed = rawPayload.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    try {
      parsed = extractJsonObject(trimmed)
    } catch {
      return null
    }
  }
  const envelope = toolCallEnvelopeSchema.safeParse(parsed)
  if (!envelope.success || !allowedToolNames.has(envelope.data.name)) return null

  let rawArgs: unknown = envelope.data.arguments ?? envelope.data.input ?? {}
  if (typeof rawArgs === 'string') {
    try {
      rawArgs = JSON.parse(rawArgs)
    } catch {
      return null
    }
  }
  if (!isPlainObject(rawArgs)) return null
  return { toolName: envelope.data.name, input: JSON.stringify(rawArgs) }
}

/**
 * Find the first `</tool_call>` closing delimiter that occurs outside a JSON
 * string literal, scanning incrementally with persisted quote/escape state.
 */
function findToolCallCloseIndex(
  buffer: string,
  startIndex: number,
  state: { inString: boolean; escaped: boolean },
): { closeIndex: number; scannedTo: number } {
  const safeLimit = buffer.length - TOOL_CALL_CLOSE.length
  let index = startIndex
  while (index <= safeLimit) {
    const ch = buffer[index]
    if (state.inString) {
      if (state.escaped) state.escaped = false
      else if (ch === '\\') state.escaped = true
      else if (ch === '"') state.inString = false
      index += 1
      continue
    }
    if (ch === '"') {
      state.inString = true
      index += 1
      continue
    }
    if (buffer.startsWith(TOOL_CALL_CLOSE, index)) {
      return { closeIndex: index, scannedTo: index }
    }
    index += 1
  }
  return { closeIndex: -1, scannedTo: Math.max(startIndex, safeLimit + 1) }
}

/**
 * Index just past the first blank line in `text`, or -1. `lineIsBlank` says
 * whether the line `text` continues has held only whitespace so far.
 */
function blankLineEnd(text: string, lineIsBlank: boolean): number {
  let blank = lineIsBlank
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '\n') {
      if (blank) return index + 1
      blank = true
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      blank = false
    }
  }
  return -1
}

type CodeSpanState = { kind: 'inline'; len: number } | { kind: 'fence'; len: number }

function updateLinePrefixState(
  text: string,
  state: { atLineStart: boolean; leadingSpaces: number; blank: boolean },
): void {
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '\n') state.blank = true
    else if (ch !== ' ' && ch !== '\t' && ch !== '\r') state.blank = false
    if (ch === '\n' || ch === '\r') {
      state.atLineStart = true
      state.leadingSpaces = 0
    } else if (state.atLineStart && ch === ' ' && state.leadingSpaces < 3) {
      state.leadingSpaces += 1
    } else {
      state.atLineStart = false
    }
  }
}

/**
 * Incremental parser that streams visible text live while buffering only the
 * shortest possible prefix when `<` could begin `<tool_call>`. Ignores literal
 * `<tool_call>` markers inside Markdown inline code spans and fenced code
 * blocks, and recognizes `</tool_call>` only outside JSON string literals.
 */
export function createToolCallStreamParser(options: {
  allowedToolNames: ReadonlySet<string>
  onEvent: (event: ParsedStreamEvent) => void
  createToolCallId?: () => string
}): ToolCallStreamParser {
  const createId = options.createToolCallId ?? (() => crypto.randomUUID())
  let mode: 'text' | 'tool-call' = 'text'
  let pending = ''
  let toolBuffer = ''
  let toolScannedIndex = 0
  let toolStringState = { inString: false, escaped: false }
  let codeState: CodeSpanState | null = null
  const linePrefix = { atLineStart: true, leadingSpaces: 0, blank: true }
  let emittedVisibleText = false
  let pendingWhitespace = ''

  const emitVisibleText = (text: string): void => {
    if (!text) return
    updateLinePrefixState(text, linePrefix)
    if (!emittedVisibleText) {
      if (/^\s*$/.test(text)) {
        pendingWhitespace += text
        return
      }
      const combined = pendingWhitespace + text
      pendingWhitespace = ''
      emittedVisibleText = true
      options.onEvent({ type: 'text', delta: combined })
      return
    }
    options.onEvent({ type: 'text', delta: text })
  }

  const emitParsedToolCall = (rawPayload: string): void => {
    const parsed = parseToolCallPayload(rawPayload, options.allowedToolNames)
    if (!parsed) return
    pendingWhitespace = ''
    options.onEvent({
      type: 'tool-call',
      toolCallId: createId(),
      toolName: parsed.toolName,
      input: parsed.input,
    })
  }

  const drain = (isFinal: boolean): void => {
    while (true) {
      if (mode === 'text') {
        if (!pending) return

        // Find the earliest backtick or (when outside a code span/fence) `<`.
        const tickIndex = pending.indexOf('`')
        // An inline span cannot cross a blank line, so an unmatched backtick must
        // not hide later tool calls. Longer runs may be fences this parser does not
        // recognize (nested in a list or quote), so those keep hiding their content.
        if (codeState?.kind === 'inline' && codeState.len < 3) {
          const spanEnd = blankLineEnd(
            tickIndex === -1 ? pending : pending.slice(0, tickIndex),
            linePrefix.blank,
          )
          if (spanEnd !== -1) {
            emitVisibleText(pending.slice(0, spanEnd))
            pending = pending.slice(spanEnd)
            codeState = null
            continue
          }
        }
        const ltIndex = codeState === null ? pending.indexOf('<') : -1
        const nextSpecial =
          tickIndex === -1
            ? ltIndex
            : ltIndex === -1
              ? tickIndex
              : Math.min(tickIndex, ltIndex)

        if (nextSpecial === -1) {
          const text = pending
          pending = ''
          emitVisibleText(text)
          return
        }
        if (nextSpecial > 0) {
          emitVisibleText(pending.slice(0, nextSpecial))
          pending = pending.slice(nextSpecial)
        }

        if (pending.startsWith('`')) {
          let runLen = 0
          while (runLen < pending.length && pending[runLen] === '`') runLen += 1
          // Wait for a non-backtick character if the chunk ended mid-backtick run.
          if (runLen === pending.length && !isFinal) return
          const ticksAtLineStart = linePrefix.atLineStart
          if (codeState === null) {
            codeState =
              ticksAtLineStart && runLen >= 3
                ? { kind: 'fence', len: runLen }
                : { kind: 'inline', len: runLen }
          } else if (codeState.kind === 'inline') {
            if (runLen === codeState.len) codeState = null
          } else if (ticksAtLineStart && runLen >= codeState.len) {
            // CommonMark closing fence: valid only if rest of line is whitespace/newline/EOF.
            let rest = runLen
            while (rest < pending.length && (pending[rest] === ' ' || pending[rest] === '\t')) {
              rest += 1
            }
            if (rest === pending.length && !isFinal) return
            if (rest === pending.length || pending[rest] === '\n' || pending[rest] === '\r') {
              codeState = null
            }
          }
          const ticks = pending.slice(0, runLen)
          pending = pending.slice(runLen)
          emitVisibleText(ticks)
          continue
        }

        if (pending.startsWith(TOOL_CALL_OPEN)) {
          pending = pending.slice(TOOL_CALL_OPEN.length)
          mode = 'tool-call'
          toolBuffer = ''
          toolScannedIndex = 0
          toolStringState = { inString: false, escaped: false }
          continue
        }
        if (!isFinal && TOOL_CALL_OPEN.startsWith(pending)) return
        emitVisibleText(pending.slice(0, 1))
        pending = pending.slice(1)
        continue
      }

      if (pending) {
        toolBuffer += pending
        pending = ''
      }
      const { closeIndex, scannedTo } = findToolCallCloseIndex(
        toolBuffer,
        toolScannedIndex,
        toolStringState,
      )
      if (closeIndex === -1) {
        toolScannedIndex = scannedTo
        return
      }
      const rawPayload = toolBuffer.slice(0, closeIndex)
      pending = toolBuffer.slice(closeIndex + TOOL_CALL_CLOSE.length)
      toolBuffer = ''
      toolScannedIndex = 0
      toolStringState = { inString: false, escaped: false }
      mode = 'text'
      emitParsedToolCall(rawPayload)
    }
  }

  return {
    push(chunk: string): void {
      if (!chunk) return
      pending += chunk
      drain(false)
    },
    flush(): ToolCallStreamFlushResult {
      drain(true)
      if (mode === 'tool-call') {
        // Discard an unclosed `<tool_call>` frame rather than executing a
        // potentially truncated tool call, and report the unfinished frame.
        toolBuffer = ''
        toolScannedIndex = 0
        toolStringState = { inString: false, escaped: false }
        pending = ''
        mode = 'text'
        return { incompleteToolCall: true }
      }
      return { incompleteToolCall: false }
    },
  }
}

/** Parse a complete model response into visible text and validated tool calls. */
export function parseToolCallsFromText(
  text: string,
  allowedToolNames: ReadonlySet<string>,
  createToolCallId?: () => string,
): {
  text: string
  toolCalls: Array<{ toolCallId: string; toolName: string; input: string }>
  incompleteToolCall: boolean
} {
  let visible = ''
  const toolCalls: Array<{ toolCallId: string; toolName: string; input: string }> = []
  const parser = createToolCallStreamParser({
    allowedToolNames,
    ...(createToolCallId ? { createToolCallId } : {}),
    onEvent(event) {
      if (event.type === 'text') visible += event.delta
      else toolCalls.push({ toolCallId: event.toolCallId, toolName: event.toolName, input: event.input })
    },
  })
  parser.push(text)
  const { incompleteToolCall } = parser.flush()
  return { text: visible, toolCalls, incompleteToolCall }
}
