import type { LanguageModel } from 'ai'
import { extractJsonObject } from '@local-brain/core'
import { TOOL_CALL_CLOSE, TOOL_CALL_OPEN } from './cli-tool-parser'

export {
  createToolCallStreamParser,
  parseToolCallsFromText,
  type ParsedStreamEvent,
  type ToolCallStreamFlushResult,
  type ToolCallStreamParser,
} from './cli-tool-parser'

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

export interface SerializedCliPrompt {
  system: string | null
  prompt: string
  /** Base64 images that `prompt` refers to by number, starting at 1. */
  images: string[]
  hasToolHistory: boolean
}

export interface PreparedCliCall {
  system: string | null
  prompt: string
  images: string[]
  jsonSchema: string | null
  allowedToolNames: ReadonlySet<string>
  /** The response is one JSON document to normalize, not prose or tool calls. */
  isJsonOutput: boolean
  /**
   * Scan the response for `<tool_call>` markup: to run declared tools, or to strip
   * tags the model imitates from earlier tool history.
   */
  parsesToolCalls: boolean
  /** The caller's `toolChoice` makes a response without a tool call an error. */
  requiresToolCall: boolean
}

type ToolResultOutput = Extract<
  Extract<LanguageModelV3Prompt[number], { role: 'tool' }>['content'][number],
  { type: 'tool-result' }
>['output']

/** Whether attached images go to the CLI, or only a note that they exist. */
export interface CliImageOptions {
  sendImages: boolean
}

/** Prompt text standing in for an attachment the CLI does not receive. */
export function attachmentNote(filename: string | undefined, mediaType: string): string {
  const kind = mediaType.startsWith('image/') ? 'an image' : 'a file'
  const name = filename ? ` named ${JSON.stringify(filename)}` : ''
  return `[The user attached ${kind}${name}, but its contents are not visible to you. If it matters to your answer, say that you cannot see it; do not guess what it shows.]`
}

/** Prompt text marking where an image the CLI does receive was attached. */
function sentImageNote(number: number, filename: string | undefined): string {
  return `[Attached image ${number}${filename ? `, named ${JSON.stringify(filename)}` : ''}]`
}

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
 * Images attached by the user are collected in the order the prompt numbers them.
 */
export function serializeCliPrompt(
  messages: LanguageModelV3Prompt,
  { sendImages }: CliImageOptions = { sendImages: true },
): SerializedCliPrompt {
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
      images: [],
      hasToolHistory: false,
    }
  }

  let hasToolHistory = false
  const sections: string[] = []
  const images: string[] = []

  for (const message of nonSystem) {
    if (message.role === 'user') {
      const parts = message.content
        .map((part) => {
          if (part.type === 'text') return part.text
          // The AI SDK has already reduced `data:` URLs to their base64 payload.
          if (sendImages && part.mediaType.startsWith('image/') && typeof part.data === 'string') {
            return sentImageNote(images.push(part.data), part.filename)
          }
          return attachmentNote(part.filename, part.mediaType)
        })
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
          parts.push(attachmentNote(part.filename, part.mediaType))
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
  return { system, prompt: sections.join('\n\n'), images, hasToolHistory }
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
export function prepareCliCall(
  options: LanguageModelV3CallOptions,
  imageOptions?: CliImageOptions,
): PreparedCliCall {
  const serialized = serializeCliPrompt(options.prompt, imageOptions)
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
  const isJsonOutput = options.responseFormat?.type === 'json' && !toolsEnabled

  return {
    system: systemSections.length > 0 ? systemSections.join('\n\n') : null,
    prompt: serialized.prompt,
    images: serialized.images,
    jsonSchema,
    allowedToolNames,
    isJsonOutput,
    parsesToolCalls: toolsEnabled || (serialized.hasToolHistory && !isJsonOutput),
    requiresToolCall:
      toolsEnabled &&
      (options.toolChoice?.type === 'required' || options.toolChoice?.type === 'tool'),
  }
}

/** The CLI stopped inside an unclosed `<tool_call>` frame. */
export function incompleteToolCallError(): Error {
  return new Error('CLI model response ended with an incomplete tool call.')
}

/** The CLI answered without the tool call that `toolChoice` demanded. */
export function missingToolCallError(toolChoice: LanguageModelV3ToolChoice | undefined): Error {
  const target = toolChoice?.type === 'tool' ? `tool "${toolChoice.toolName}"` : 'a declared tool'
  return new Error(`CLI model did not invoke required ${target}.`)
}
