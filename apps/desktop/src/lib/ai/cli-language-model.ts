import {
  cliAiCancel,
  cliAiStart,
  onCliAiEvent,
  safeSlice,
  type AiProviderId,
  type CliAiStartRequest,
} from '@local-brain/core'
import { errorMessage } from '../utils'
import { isCliImageRejection } from './cli-images'
import {
  createToolCallStreamParser,
  incompleteToolCallError,
  missingToolCallError,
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
  type PreparedCliCall,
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

/** Shown above an answer the CLI gave without the images the user attached. */
function imagesIgnoredNotice(provider: AiProviderId, reason: string): string {
  const cli = provider === 'claude' ? 'Claude CLI' : 'Codex CLI'
  const summary = safeSlice(reason.replace(/\s+/g, ' ').trim(), 200)
  return `${cli} could not use the attached images, so this answer is based on the text alone. It reported: ${summary}\n\n`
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
  // Every tool step resends the conversation. Once the CLI has refused its
  // images, later steps of the same turn go straight to the text note.
  let imagesRefused = false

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
          images: prepared.images,
        },
        options.abortSignal,
      )

      const content: LanguageModelV3Content[] = []
      let finishReason: LanguageModelV3FinishReason = { unified: 'stop', raw: 'stop' }
      if (prepared.parsesToolCalls) {
        const parsed = parseToolCallsFromText(result.text, prepared.allowedToolNames)
        if (parsed.incompleteToolCall) throw incompleteToolCallError()
        if (prepared.requiresToolCall && parsed.toolCalls.length === 0) {
          throw missingToolCallError(options.toolChoice)
        }
        if (parsed.text) content.push({ type: 'text', text: parsed.text })
        for (const call of parsed.toolCalls) {
          content.push({ type: 'tool-call', ...call })
        }
        if (parsed.toolCalls.length > 0) finishReason = { unified: 'tool-calls', raw: 'tool_calls' }
      } else {
        const text = prepared.isJsonOutput ? normalizeStructuredJsonOutput(result.text) : result.text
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

      const prepared = prepareCliCall(options, { sendImages: !imagesRefused })
      let runId = ''
      let pendingNotice: string | null = null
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
      const parser = prepared.parsesToolCalls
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
      /** Shown only once the retried run responds, so a second failure reads as itself. */
      const emitPendingNotice = (): void => {
        if (!pendingNotice || prepared.isJsonOutput) return
        const notice = pendingNotice
        pendingNotice = null
        emitTextDelta(notice)
        closeTextIfStarted()
      }
      const feedText = (chunk: string): void => {
        if (parser) parser.push(chunk)
        else if (prepared.isJsonOutput) rawJsonBuffer += chunk
        else emitTextDelta(chunk)
      }
      /** Finish the stream normally; abort and cancel have their own teardown below. */
      const closeStream = (): void => {
        closed = true
        cleanup()
        streamController?.close()
      }
      const failStream = (error: Error): void => {
        streamController?.enqueue({ type: 'error', error })
        closeStream()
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

      /**
       * After a refusal of the images, answer from the text instead. Returns
       * false when the failure is about something else.
       */
      const retryWithoutImages = (reason: string): boolean => {
        if (imagesRefused || prepared.images.length === 0 || receivedAnyDelta) return false
        if (!isCliImageRejection(reason)) return false
        imagesRefused = true
        pendingNotice = imagesIgnoredNotice(config.provider, reason)
        unlisten?.()
        unlisten = null
        startRun(prepareCliCall(options, { sendImages: false })).catch((error: unknown) => {
          if (!closed) failStream(new Error(errorMessage(error)))
        })
        return true
      }
      const startRun = async (call: PreparedCliCall): Promise<void> => {
        const currentRunId = crypto.randomUUID()
        runId = currentRunId
        const stop = await onCliAiEvent(currentRunId, (event) => {
          if (closed || !streamController || runId !== currentRunId) return
          if (event.type === 'text-delta') {
            if (!event.text) return
            emitPendingNotice()
            receivedAnyDelta = true
            feedText(event.text)
          } else if (event.type === 'done') {
            emitPendingNotice()
            if (!prepared.isJsonOutput && !receivedAnyDelta && event.text) feedText(event.text)
            let incompleteToolCall = false
            if (parser) {
              incompleteToolCall = parser.flush().incompleteToolCall
            } else if (prepared.isJsonOutput) {
              const normalized = normalizeStructuredJsonOutput(event.text || rawJsonBuffer)
              if (normalized) emitTextDelta(normalized)
            }
            closeTextIfStarted()
            if (incompleteToolCall) {
              failStream(incompleteToolCallError())
              return
            }
            if (prepared.requiresToolCall && emittedToolCalls === 0) {
              failStream(missingToolCallError(options.toolChoice))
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
            closeStream()
          } else if (!retryWithoutImages(event.message)) {
            closeTextIfStarted()
            failStream(new Error(event.message))
          }
        })
        if (closed || options.abortSignal?.aborted) {
          stop()
          handleAbort()
          return
        }
        unlisten = stop
        await cliAiStart({
          runId: currentRunId,
          provider: config.provider,
          binaryPath: normalizedBinaryPath,
          model: normalizedModel,
          system: call.system,
          prompt: call.prompt,
          jsonSchema: call.jsonSchema,
          images: call.images,
        })
      }

      try {
        await startRun(prepared)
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
