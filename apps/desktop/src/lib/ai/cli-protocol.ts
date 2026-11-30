import type { LanguageModel } from 'ai'
import { z } from 'zod'
import { extractJsonObject } from '@local-brain/core'

export type LanguageModelV3 = Extract<LanguageModel, { specificationVersion: 'v3' }>
export type LanguageModelV3CallOptions = Parameters<LanguageModelV3['doGenerate']>[0]
export type LanguageModelV3GenerateResult = Awaited<ReturnType<LanguageModelV3['doGenerate']>>
export type LanguageModelV3StreamResult = Awaited<ReturnType<LanguageModelV3['doStream']>>
export type LanguageModelV3StreamPart =
  LanguageModelV3StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never
export type LanguageModelV3Content = LanguageModelV3GenerateResult['content'][number]
export type LanguageModelV3Usage = LanguageModelV3GenerateResult['usage']
export type LanguageModelV3FinishReason = LanguageModelV3GenerateResult['finishReason']
export type LanguageModelV3Prompt = LanguageModelV3CallOptions['prompt']
export type LanguageModelV3FunctionTool = Extract<
  NonNullable<LanguageModelV3CallOptions['tools']>[number],
  { type: 'function' }
>
export type LanguageModelV3ToolChoice = NonNullable<LanguageModelV3CallOptions['toolChoice']>

const TOOL_CALL_OPEN = '<tool_call>'
const TOOL_CALL_CLOSE = '</tool_call>'

export type ParsedStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: string }

export interface SerializedCliPrompt {
  system: string | null
  prompt: string
  hasToolHistory: boolean
}

export interface PreparedCliCall {
  system: string | null
  prompt: string
  jsonSchema: string | null
  allowedToolNames: ReadonlySet<string>
  toolsEnabled: boolean
  hasToolHistory: boolean
}

export interface ToolCallStreamParser {
  push(chunk: string): void
  flush(): void
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type ToolResultOutput = Extract<
  Extract<LanguageModelV3Prompt[number], { role: 'tool' }>['content'][number],
  { type: 'tool-result' }
>['output']

function formatToolResultOutput(output: ToolResultOutput): string {
  switch (output.type) {
    case 'text':
      return output.value
    case 'json':
      return JSON.stringify(output.value)
    case 'error-text':
      return `Error: ${output.value}`
    case 'error-json':
      return `Error: ${JSON.stringify(output.value)}`
    case 'execution-denied':
      return output.reason ? `Execution denied: ${output.reason}` : 'Execution denied.'
    case 'content':
      return output.value
        .map((part) => {
          if (part.type === 'text') return part.text
          if (part.type === 'file-data') return `[File: ${part.filename ?? part.mediaType}]`
          if (part.type === 'file-url') return `[File URL: ${part.url}]`
          if (part.type === 'file-id')
            return `[File ID: ${typeof part.fileId === 'string' ? part.fileId : JSON.stringify(part.fileId)}]`
          if (part.type === 'image-data') return `[Image: ${part.mediaType}]`
          if (part.type === 'image-url') return `[Image URL: ${part.url}]`
          if (part.type === 'image-file-id')
            return `[Image ID: ${typeof part.fileId === 'string' ? part.fileId : JSON.stringify(part.fileId)}]`
          return '[Custom content]'
        })
        .join('\n')
  }
}

/**
 * Serialize a Vercel AI SDK v3 prompt into `(system, prompt)` strings for
 * stateless local CLI runs, preserving multi-turn and tool call/result history.
 */
export function serializeCliPrompt(messages: LanguageModelV3Prompt): SerializedCliPrompt {
  const systemParts: string[] = []
  const nonSystem: Array<Exclude<LanguageModelV3Prompt[number], { role: 'system' }>> = []

  for (const message of messages) {
    if (message.role === 'system') {
      const trimmed = message.content.trim()
      if (trimmed) systemParts.push(trimmed)
    } else {
      nonSystem.push(message)
    }
  }

  const system = systemParts.length > 0 ? systemParts.join('\n\n') : null
  if (
    nonSystem.length === 1 &&
    nonSystem[0]?.role === 'user' &&
    nonSystem[0].content.every((part) => part.type === 'text')
  ) {
    return {
      system,
      prompt: nonSystem[0].content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
      hasToolHistory: false,
    }
  }

  let hasToolHistory = false
  const sections: string[] = []

  for (const message of nonSystem) {
    if (message.role === 'user') {
      const parts = message.content
        .map((part) =>
          part.type === 'text' ? part.text : `[Attachment: ${part.filename ?? part.mediaType}]`,
        )
        .filter(Boolean)
      if (parts.length > 0) sections.push(`User:\n${parts.join('\n')}`)
    } else if (message.role === 'assistant') {
      const parts: string[] = []
      for (const part of message.content) {
        if (part.type === 'text' && part.text) {
          parts.push(part.text)
        } else if (part.type === 'tool-call') {
          hasToolHistory = true
          parts.push(
            `${TOOL_CALL_OPEN}${JSON.stringify({ id: part.toolCallId, name: part.toolName, arguments: part.input ?? {} })}${TOOL_CALL_CLOSE}`,
          )
        } else if (part.type === 'tool-result') {
          hasToolHistory = true
          parts.push(
            `<tool_result name="${part.toolName}" call_id="${part.toolCallId}">\n${formatToolResultOutput(part.output)}\n</tool_result>`,
          )
        } else if (part.type === 'file') {
          parts.push(`[Attachment: ${part.filename ?? part.mediaType}]`)
        }
      }
      if (parts.length > 0) sections.push(`Assistant:\n${parts.join('\n')}`)
    } else {
      const parts: string[] = []
      for (const part of message.content) {
        hasToolHistory = true
        if (part.type === 'tool-result') {
          parts.push(
            `<tool_result name="${part.toolName}" call_id="${part.toolCallId}">\n${formatToolResultOutput(part.output)}\n</tool_result>`,
          )
        } else {
          const suffix = part.reason ? ` (${part.reason})` : ''
          parts.push(
            `<tool_approval approval_id="${part.approvalId}" approved="${String(part.approved)}">${suffix}</tool_approval>`,
          )
        }
      }
      if (parts.length > 0) sections.push(`Tool results:\n${parts.join('\n')}`)
    }
  }

  if (nonSystem.at(-1)?.role === 'tool') {
    sections.push('Continue as the Assistant based on the tool results above.')
  }
  return { system, prompt: sections.join('\n\n'), hasToolHistory }
}

/** Build the strict tool-calling instruction block appended to `system`. */
export function buildToolProtocolSystemPrompt(
  tools: readonly LanguageModelV3FunctionTool[],
  toolChoice?: LanguageModelV3ToolChoice,
): string {
  const listed =
    toolChoice?.type === 'tool' ? tools.filter((t) => t.name === toolChoice.toolName) : tools
  const toolLines = (listed.length > 0 ? listed : tools).map((tool) => {
    const desc = tool.description?.trim()
    return `${desc ? `- ${tool.name}: ${desc}` : `- ${tool.name}`}\n  Parameters JSON Schema: ${JSON.stringify(tool.inputSchema)}`
  })
  const extraRules: string[] = []
  if (toolChoice?.type === 'required') {
    extraRules.push('- You MUST invoke at least one declared tool in this response.')
  } else if (toolChoice?.type === 'tool') {
    extraRules.push(`- You MUST invoke the "${toolChoice.toolName}" tool in this response.`)
  }
  return [
    'Local Brain tool-calling protocol:',
    'You are running inside Local Brain. Do NOT invoke shell, filesystem, or web tools. Only the Local Brain tools declared below are available.',
    '',
    'Declared tools:',
    ...toolLines,
    '',
    'Output rules:',
    `- To invoke one or more tools, output ONLY ${TOOL_CALL_OPEN}{"name":"<toolName>","arguments":{...}}${TOOL_CALL_CLOSE} block(s) and stop immediately — output no prose before or after.`,
    '- "arguments" MUST be a valid JSON object conforming to the tool\'s Parameters JSON Schema.',
    '- When you are ready to answer the user directly, write your final markdown response directly with NO <tool_call> tags.',
    ...extraRules,
  ].join('\n')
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
 * Incremental parser that streams visible text live while buffering only the
 * shortest possible prefix when `<` could begin `<tool_call>`. Ignores literal
 * `<tool_call>` markers inside Markdown backtick code spans and recognizes
 * `</tool_call>` only outside JSON string literals.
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
  let codeDelimiterLen: number | null = null
  let emittedVisibleText = false
  let pendingWhitespace = ''

  const emitVisibleText = (text: string): void => {
    if (!text) return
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

        // Find the earliest backtick or (when outside a code span) `<`.
        const tickIndex = pending.indexOf('`')
        const ltIndex = codeDelimiterLen === null ? pending.indexOf('<') : -1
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
          const ticks = pending.slice(0, runLen)
          pending = pending.slice(runLen)
          if (codeDelimiterLen === null) codeDelimiterLen = runLen
          else if (codeDelimiterLen === runLen) codeDelimiterLen = null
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
    flush(): void {
      drain(true)
      if (mode === 'tool-call') {
        // Discard an unclosed `<tool_call>` frame rather than executing a
        // potentially truncated tool call.
        toolBuffer = ''
        toolScannedIndex = 0
        toolStringState = { inString: false, escaped: false }
        pending = ''
        mode = 'text'
      }
    },
  }
}

/** Parse a complete model response into visible text and validated tool calls. */
export function parseToolCallsFromText(
  text: string,
  allowedToolNames: ReadonlySet<string>,
  createToolCallId?: () => string,
): { text: string; toolCalls: Array<{ toolCallId: string; toolName: string; input: string }> } {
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
  parser.flush()
  return { text: visible, toolCalls }
}

/** Extract clean JSON text from structured output even when wrapped in fences or prose. */
export function normalizeStructuredJsonOutput(rawText: string): string {
  const trimmed = rawText.trim()
  if (!trimmed) return trimmed
  try {
    JSON.parse(trimmed)
    return trimmed
  } catch {
    // Fall through to balanced JSON object extraction.
  }
  try {
    return JSON.stringify(extractJsonObject(trimmed))
  } catch {
    return trimmed
  }
}

/** Assemble the CLI system prompt, user prompt, JSON schema, and active tool set for a call. */
export function prepareCliCall(options: LanguageModelV3CallOptions): PreparedCliCall {
  const serialized = serializeCliPrompt(options.prompt)
  const functionTools = (options.tools ?? []).filter(
    (tool): tool is LanguageModelV3FunctionTool => tool.type === 'function',
  )
  const declaredToolNames = new Set(functionTools.map((tool) => tool.name))
  const toolsEnabled = functionTools.length > 0 && options.toolChoice?.type !== 'none'
  const allowedToolNames = new Set<string>(
    toolsEnabled
      ? options.toolChoice?.type === 'tool'
        ? declaredToolNames.has(options.toolChoice.toolName)
          ? [options.toolChoice.toolName]
          : []
        : declaredToolNames
      : [],
  )
  const systemSections: string[] = []
  if (serialized.system) systemSections.push(serialized.system)
  if (toolsEnabled) {
    systemSections.push(buildToolProtocolSystemPrompt(functionTools, options.toolChoice))
  } else if (options.toolChoice?.type === 'none' && serialized.hasToolHistory) {
    systemSections.push(
      'Do not call any tools on this turn. Answer the user directly using the information already gathered.',
    )
  }
  const jsonSchema =
    options.responseFormat?.type === 'json' && options.responseFormat.schema
      ? JSON.stringify(options.responseFormat.schema)
      : null

  return {
    system: systemSections.length > 0 ? systemSections.join('\n\n') : null,
    prompt: serialized.prompt,
    jsonSchema,
    allowedToolNames,
    toolsEnabled,
    hasToolHistory: serialized.hasToolHistory,
  }
}
