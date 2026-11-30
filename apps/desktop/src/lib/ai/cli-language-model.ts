import {
  cliAiCancel,
  cliAiStart,
  onCliAiEvent,
  type AiProviderId,
  type CliAiStartRequest,
} from '@local-brain/core'
import {
  createToolCallStreamParser,
  normalizeStructuredJsonOutput,
  parseToolCallsFromText,
  prepareCliCall,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3Content,
  type LanguageModelV3FinishReason,
  type LanguageModelV3GenerateResult,
  type LanguageModelV3StreamPart,
  type LanguageModelV3StreamResult,
  type LanguageModelV3Usage,
} from './cli-protocol'

export {
  buildToolProtocolSystemPrompt,
  createToolCallStreamParser,
  normalizeStructuredJsonOutput,
  parseToolCallsFromText,
  serializeCliPrompt,
  type LanguageModelV3,
  type ParsedStreamEvent,
  type SerializedCliPrompt,
  type ToolCallStreamParser,
} from './cli-protocol'

export interface CliLanguageModelConfig {
  provider: AiProviderId
  model?: string | null
  binaryPath?: string | null
}

export interface CliAiRunResult {
  text: string
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
}

function createAbortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason.trim() ? reason : 'Request aborted.')
  error.name = 'AbortError'
  return error
}

function buildUsage(inputTokens?: number | null, outputTokens?: number | null): LanguageModelV3Usage {
  const input = typeof inputTokens === 'number' ? inputTokens : undefined
  const output = typeof outputTokens === 'number' ? outputTokens : undefined
  return {
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: output, text: output, reasoning: undefined },
  }
}

/**
 * Execute one complete CLI AI request over Tauri IPC, subscribing to
 * `cli-ai:<runId>` before calling `cli_ai_start` and wiring abort cancellation.
 */
export async function runCliAiOnce(
  request: Omit<CliAiStartRequest, 'runId'>,
  abortSignal?: AbortSignal,
): Promise<CliAiRunResult> {
  if (abortSignal?.aborted) throw createAbortError(abortSignal)

  const runId = crypto.randomUUID()
  let accumulated = ''
  let settled = false
  let unlisten: (() => void) | null = null
  let resolvePromise!: (result: CliAiRunResult) => void
  let rejectPromise!: (error: Error) => void
  const completion = new Promise<CliAiRunResult>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  // Prevent unhandled-rejection warnings if `completion` settles before `await cliAiStart(...)` completes.
  void completion.catch(() => undefined)

  const cleanup = (): void => {
    if (abortSignal) abortSignal.removeEventListener('abort', handleAbort)
    if (unlisten) {
      const stop = unlisten
      unlisten = null
      stop()
    }
  }
  const finish = (outcome: { ok: true; value: CliAiRunResult } | { ok: false; error: Error }): void => {
    if (settled) return
    settled = true
    cleanup()
    if (outcome.ok) resolvePromise(outcome.value)
    else rejectPromise(outcome.error)
  }
  const handleAbort = (): void => {
    void cliAiCancel(runId).catch(() => undefined)
    finish({ ok: false, error: createAbortError(abortSignal) })
  }
  if (abortSignal) abortSignal.addEventListener('abort', handleAbort, { once: true })

  try {
    const stop = await onCliAiEvent(runId, (event) => {
      if (settled) return
      if (event.type === 'text-delta') accumulated += event.text
      else if (event.type === 'done') {
        finish({
          ok: true,
          value: {
            text: event.text || accumulated,
            model: event.model ?? null,
            inputTokens: event.inputTokens ?? null,
            outputTokens: event.outputTokens ?? null,
          },
        })
      } else {
        finish({ ok: false, error: new Error(event.message) })
      }
    })
    if (settled || abortSignal?.aborted) {
      stop()
      handleAbort()
      return await completion
    }
    unlisten = stop
    await cliAiStart({ ...request, runId })
  } catch (error) {
    void cliAiCancel(runId).catch(() => undefined)
    finish({ ok: false, error: error instanceof Error ? error : new Error(String(error)) })
  }
  return await completion
}

/**
 * Create a Vercel AI SDK v3 `LanguageModel` backed by a locally installed and
 * signed-in Claude or Codex CLI over Tauri IPC (`cli_ai_start` / `cli_ai_cancel`).
 */
export function createCliLanguageModel(config: CliLanguageModelConfig): LanguageModelV3 {
  const normalizedModel = config.model?.trim() || null
  const normalizedBinaryPath = config.binaryPath?.trim() || null
  const modelId = normalizedModel ?? 'default'

  return {
    specificationVersion: 'v3',
    provider: config.provider,
    modelId,
    supportedUrls: {},

    async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
      const prepared = prepareCliCall(options)
      const result = await runCliAiOnce(
        {
          provider: config.provider,
          binaryPath: normalizedBinaryPath,
          model: normalizedModel,
          system: prepared.system,
          prompt: prepared.prompt,
          jsonSchema: prepared.jsonSchema,
        },
        options.abortSignal,
      )

      const content: LanguageModelV3Content[] = []
      let finishReason: LanguageModelV3FinishReason = { unified: 'stop', raw: 'stop' }
      const isJsonOutput = options.responseFormat?.type === 'json' && !prepared.toolsEnabled
      const requiresToolCall =
        prepared.toolsEnabled &&
        (options.toolChoice?.type === 'required' || options.toolChoice?.type === 'tool')
      if (prepared.toolsEnabled || (prepared.hasToolHistory && !isJsonOutput)) {
        const parsed = parseToolCallsFromText(result.text, prepared.allowedToolNames)
        if (parsed.incompleteToolCall) {
          throw new Error('CLI model response ended with an incomplete tool call.')
        }
        if (requiresToolCall && parsed.toolCalls.length === 0) {
          const target =
            options.toolChoice?.type === 'tool' ? `tool "${options.toolChoice.toolName}"` : 'a declared tool'
          throw new Error(`CLI model did not invoke required ${target}.`)
        }
        if (parsed.text) content.push({ type: 'text', text: parsed.text })
        for (const call of parsed.toolCalls) {
          content.push({ type: 'tool-call', ...call })
        }
        if (parsed.toolCalls.length > 0) finishReason = { unified: 'tool-calls', raw: 'tool_calls' }
      } else {
        const text = isJsonOutput ? normalizeStructuredJsonOutput(result.text) : result.text
        if (text) content.push({ type: 'text', text })
      }

      return {
        content,
        finishReason,
        usage: buildUsage(result.inputTokens, result.outputTokens),
        response: { id: crypto.randomUUID(), timestamp: new Date(), modelId: result.model ?? modelId },
        warnings: [],
      }
    },

    async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
      if (options.abortSignal?.aborted) throw createAbortError(options.abortSignal)

      const prepared = prepareCliCall(options)
      const runId = crypto.randomUUID()
      const isJsonOutput = options.responseFormat?.type === 'json' && !prepared.toolsEnabled
      const requiresToolCall =
        prepared.toolsEnabled &&
        (options.toolChoice?.type === 'required' || options.toolChoice?.type === 'tool')
      const useToolParser = prepared.toolsEnabled || (prepared.hasToolHistory && !isJsonOutput)
      let unlisten: (() => void) | null = null
      let closed = false
      let textPartSeq = 0
      let activeTextPartId: string | null = null
      let receivedAnyDelta = false
      let emittedToolCalls = 0
      let rawJsonBuffer = ''
      let streamController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | null = null

      const cleanup = (): void => {
        if (options.abortSignal) options.abortSignal.removeEventListener('abort', handleAbort)
        if (unlisten) {
          const stop = unlisten
          unlisten = null
          stop()
        }
      }
      const closeTextIfStarted = (): void => {
        if (!activeTextPartId || !streamController) return
        const id = activeTextPartId
        activeTextPartId = null
        streamController.enqueue({ type: 'text-end', id })
      }
      const emitTextDelta = (delta: string): void => {
        if (!delta || closed || !streamController) return
        if (!activeTextPartId) {
          activeTextPartId = `text-${runId}-${++textPartSeq}`
          streamController.enqueue({ type: 'text-start', id: activeTextPartId })
        }
        streamController.enqueue({ type: 'text-delta', id: activeTextPartId, delta })
      }
      const parser = useToolParser
        ? createToolCallStreamParser({
            allowedToolNames: prepared.allowedToolNames,
            onEvent(parsed) {
              if (closed || !streamController) return
              if (parsed.type === 'text') {
                emitTextDelta(parsed.delta)
              } else {
                closeTextIfStarted()
                emittedToolCalls += 1
                streamController.enqueue(parsed)
              }
            },
          })
        : null
      const feedText = (chunk: string): void => {
        if (parser) parser.push(chunk)
        else if (isJsonOutput) rawJsonBuffer += chunk
        else emitTextDelta(chunk)
      }
      const handleAbort = (): void => {
        if (closed) return
        closed = true
        cleanup()
        void cliAiCancel(runId).catch(() => undefined)
        streamController?.error(createAbortError(options.abortSignal))
      }

      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          streamController = controller
          controller.enqueue({ type: 'stream-start', warnings: [] })
        },
        cancel() {
          if (closed) return
          closed = true
          cleanup()
          void cliAiCancel(runId).catch(() => undefined)
        },
      })
      if (options.abortSignal) options.abortSignal.addEventListener('abort', handleAbort, { once: true })

      try {
        const stop = await onCliAiEvent(runId, (event) => {
          if (closed || !streamController) return
          if (event.type === 'text-delta') {
            if (!event.text) return
            receivedAnyDelta = true
            feedText(event.text)
          } else if (event.type === 'done') {
            if (!isJsonOutput && !receivedAnyDelta && event.text) feedText(event.text)
            let incompleteToolCall = false
            if (parser) {
              incompleteToolCall = parser.flush().incompleteToolCall
            } else if (isJsonOutput) {
              const normalized = normalizeStructuredJsonOutput(event.text || rawJsonBuffer)
              if (normalized) emitTextDelta(normalized)
            }
            closeTextIfStarted()
            if (incompleteToolCall) {
              streamController.enqueue({
                type: 'error',
                error: new Error('CLI model response ended with an incomplete tool call.'),
              })
              closed = true
              cleanup()
              streamController.close()
              return
            }
            if (requiresToolCall && emittedToolCalls === 0) {
              const target =
                options.toolChoice?.type === 'tool'
                  ? `tool "${options.toolChoice.toolName}"`
                  : 'a declared tool'
              streamController.enqueue({
                type: 'error',
                error: new Error(`CLI model did not invoke required ${target}.`),
              })
              closed = true
              cleanup()
              streamController.close()
              return
            }
            streamController.enqueue({
              type: 'response-metadata',
              id: runId,
              timestamp: new Date(),
              modelId: event.model ?? modelId,
            })
            streamController.enqueue({
              type: 'finish',
              usage: buildUsage(event.inputTokens, event.outputTokens),
              finishReason:
                emittedToolCalls > 0
                  ? { unified: 'tool-calls', raw: 'tool_calls' }
                  : { unified: 'stop', raw: 'stop' },
            })
            closed = true
            cleanup()
            streamController.close()
          } else {
            closeTextIfStarted()
            streamController.enqueue({ type: 'error', error: new Error(event.message) })
            closed = true
            cleanup()
            streamController.close()
          }
        })
        if (closed || options.abortSignal?.aborted) {
          stop()
          handleAbort()
          return { stream }
        }
        unlisten = stop
        await cliAiStart({
          runId,
          provider: config.provider,
          binaryPath: normalizedBinaryPath,
          model: normalizedModel,
          system: prepared.system,
          prompt: prepared.prompt,
          jsonSchema: prepared.jsonSchema,
        })
      } catch (error) {
        closed = true
        cleanup()
        void cliAiCancel(runId).catch(() => undefined)
        throw error
      }
      return { stream }
    },
  }
}
