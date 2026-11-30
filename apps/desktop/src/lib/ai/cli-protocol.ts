import type { LanguageModel } from 'ai'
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
            `${TOOL_CALL_OPEN}${JSON.stringify({ name: part.toolName, arguments: part.input ?? {} })}${TOOL_CALL_CLOSE}`,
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
  if (!isPlainObject(parsed)) return null
  const name = parsed['name']
  if (typeof name !== 'string' || !allowedToolNames.has(name)) return null

  let rawArgs: unknown = parsed['arguments'] ?? parsed['input'] ?? {}
  if (typeof rawArgs === 'string') {
    try {
      rawArgs = JSON.parse(rawArgs)
    } catch {
      return null
    }
  }
  if (!isPlainObject(rawArgs)) return null
  return { toolName: name, input: JSON.stringify(rawArgs) }
}

/**
 * Incremental parser that streams visible text live while buffering only the
 * shortest possible prefix when `<` could begin `<tool_call>`.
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

  const drain = (): void => {
    while (true) {
      if (mode === 'text') {
        if (!pending) return
        const ltIndex = pending.indexOf('<')
        if (ltIndex === -1) {
          const text = pending
          pending = ''
          emitVisibleText(text)
          return
        }
        if (ltIndex > 0) {
          emitVisibleText(pending.slice(0, ltIndex))
          pending = pending.slice(ltIndex)
        }
        if (pending.startsWith(TOOL_CALL_OPEN)) {
          pending = pending.slice(TOOL_CALL_OPEN.length)
          mode = 'tool-call'
          toolBuffer = ''
          continue
        }
        if (TOOL_CALL_OPEN.startsWith(pending)) return
        emitVisibleText(pending.slice(0, 1))
        pending = pending.slice(1)
        continue
      }

      if (pending) {
        toolBuffer += pending
        pending = ''
      }
      const closeIndex = toolBuffer.indexOf(TOOL_CALL_CLOSE)
      if (closeIndex === -1) return
      const rawPayload = toolBuffer.slice(0, closeIndex)
      pending = toolBuffer.slice(closeIndex + TOOL_CALL_CLOSE.length)
      toolBuffer = ''
      mode = 'text'
      emitParsedToolCall(rawPayload)
    }
  }

  return {
    push(chunk: string): void {
      if (!chunk) return
      pending += chunk
      drain()
    },
    flush(): void {
      if (mode === 'text') {
        if (!pending) return
        const remaining = pending
        pending = ''
        emitVisibleText(remaining)
      } else {
        const remaining = toolBuffer + pending
        toolBuffer = ''
        pending = ''
        mode = 'text'
        emitParsedToolCall(remaining)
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
  const toolsEnabled = functionTools.length > 0 && options.toolChoice?.type !== 'none'
  const allowedToolNames = new Set<string>(
    toolsEnabled
      ? options.toolChoice?.type === 'tool'
        ? [options.toolChoice.toolName]
        : functionTools.map((tool) => tool.name)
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
