import {
  createUIMessageStream,
  readUIMessageStream,
  type LanguageModel,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import type { DatabaseIdentity } from '@local-brain/core'
import { errorMessage } from '../utils'
import { generateAndPersistConversationTitle } from './conversation-title'
import { persistAssistantForTurn, type AssistantPersistenceTurn } from './chat-persistence'
import type { ChatTurnLifecycle } from './chat-turn-lifecycle'
import { messageHasAwaitingToolApproval, uiMessageText } from './ui-message-utils'

/** Backstop for an empty/tool-only provider completion. */
export const CHAT_NO_REPLY_FALLBACK =
  'I couldn’t finish answering from the records I gathered. Try narrowing the question or asking again.'

/** Emit a single completed assistant text message as a UIMessageChunk stream. */
export function staticAssistantStream(
  message: UIMessage,
  finishReason: 'error' | 'stop',
): ReadableStream<UIMessageChunk> {
  const text = uiMessageText(message)
  const textId = `${message.id}-text`
  return createUIMessageStream<UIMessage>({
    execute: ({ writer }) => {
      writer.write({ type: 'start', messageId: message.id })
      writer.write({ type: 'text-start', id: textId })
      writer.write({ type: 'text-delta', id: textId, delta: text })
      writer.write({ type: 'text-end', id: textId })
      writer.write({ type: 'finish', finishReason })
    },
  })
}

/** Emit a clean abort-only UI message stream when a turn is stopped before streaming begins. */
export function abortedEmptyStream(): ReadableStream<UIMessageChunk> {
  return createUIMessageStream<UIMessage>({
    execute: ({ writer }) => {
      writer.write({ type: 'abort' })
    },
  })
}

/**
 * Watch a teed UI stream and persist the assistant snapshot as soon as a
 * pending tool approval appears so reload never loses the approval card.
 */
export function watchPendingApprovalPersistence({
  conversationId,
  latestAssistant,
  model,
  stream,
  identity,
  turn,
}: {
  conversationId: string
  latestAssistant: UIMessage | undefined
  model: string
  stream: ReadableStream<UIMessageChunk>
  identity: DatabaseIdentity
  turn: AssistantPersistenceTurn
}): void {
  void (async () => {
    const readerOptions = {
      stream,
      onError: () => undefined,
      ...(latestAssistant ? { message: latestAssistant } : {}),
    }
    let persistedPendingApproval = false
    for await (const message of readUIMessageStream(readerOptions)) {
      if (!persistedPendingApproval && messageHasAwaitingToolApproval(message)) {
        persistedPendingApproval = true
        await persistAssistantForTurn(
          conversationId,
          message,
          model,
          'streaming',
          null,
          identity,
          turn,
        )
      }
    }
  })().catch(() => undefined)
}

/**
 * Adapt a raw AI SDK UI stream with approval-lease registration, fallback text
 * injection, final persistence/rollback, and optional conversation-title generation.
 */
export function createResponseUIStream({
  rawStream,
  messages,
  trigger,
  chatId,
  turnResponseId,
  model,
  label,
  turnIdentity,
  responseTurn,
  lifecycle,
  replaceableTitle,
  titleUserText,
  abortSignal,
  onConversationTitleUpdated,
  onTurnFinished,
}: {
  rawStream: ReadableStream<UIMessageChunk>
  messages: readonly UIMessage[]
  trigger: string
  chatId: string
  turnResponseId: string
  model: LanguageModel
  label: string
  turnIdentity: DatabaseIdentity
  responseTurn: AssistantPersistenceTurn
  lifecycle: ChatTurnLifecycle
  replaceableTitle: string | null
  titleUserText: string
  abortSignal?: AbortSignal
  onConversationTitleUpdated: ((conversationId: string) => void) | undefined
  onTurnFinished: ((conversationId: string) => void) | undefined
}): ReadableStream<UIMessageChunk> {
  const latest = messages[messages.length - 1]
  let failureText: string | null = null
  const stream = createUIMessageStream<UIMessage>({
    onError: errorMessage,
    originalMessages: [...messages],
    generateId: () => turnResponseId,
    execute: async ({ writer }) => {
      let hasReplyText =
        trigger !== 'regenerate-message' &&
        latest?.role === 'assistant' &&
        uiMessageText(latest).trim().length > 0
      let awaitingApproval = false
      const reader = rawStream.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === 'text-delta' && value.delta.trim()) hasReplyText = true
          if (value.type === 'tool-approval-request') {
            awaitingApproval = true
            lifecycle.recordApprovalLease(value.approvalId, turnIdentity)
          }
          if (value.type === 'error') failureText = value.errorText
          if (value.type === 'error' || value.type === 'abort') {
            lifecycle.markFailed()
          }
          if (
            value.type === 'finish' &&
            !hasReplyText &&
            !awaitingApproval &&
            !lifecycle.isFailed()
          ) {
            const textId = `${turnResponseId}-fallback`
            writer.write({ type: 'text-start', id: textId })
            writer.write({ type: 'text-delta', id: textId, delta: CHAT_NO_REPLY_FALLBACK })
            writer.write({ type: 'text-end', id: textId })
            hasReplyText = true
          }
          writer.write(value)
        }
      } catch (error) {
        failureText = errorMessage(error)
        lifecycle.markFailed()
        throw error
      }
    },
    onFinish: async ({ responseMessage, finishReason, isAborted }) => {
      const aborted = isAborted || Boolean(abortSignal?.aborted)
      // A failure before the first step has no finish reason, only its error text.
      const failure = aborted
        ? null
        : (failureText ??
          (finishReason === 'error' ? 'The model response ended with an error.' : null))
      const status =
        failure !== null
          ? 'error'
          : messageHasAwaitingToolApproval(responseMessage)
            ? 'streaming'
            : 'done'
      const failedResponse = aborted || lifecycle.isFailed() || failure !== null
      try {
        if (failedResponse) lifecycle.revokeResponseApprovals()
        if (trigger === 'regenerate-message' && failedResponse) {
          await lifecycle.startRegenerationRollback()
          return
        }
        await persistAssistantForTurn(
          chatId,
          responseMessage,
          label,
          status,
          failure,
          turnIdentity,
          responseTurn,
        )
      } finally {
        lifecycle.removeAbortListener()
        lifecycle.finishPersistenceOwnership(responseTurn)
        onTurnFinished?.(chatId)
      }
      const assistantText = uiMessageText(responseMessage)
      if (
        replaceableTitle !== null &&
        failure === null &&
        (!aborted || assistantText.trim().length > 0)
      ) {
        generateAndPersistConversationTitle({
          assistantText,
          conversationId: chatId,
          fallbackTitle: replaceableTitle,
          model,
          onUpdated: onConversationTitleUpdated,
          userText: titleUserText,
          databaseIdentity: turnIdentity,
        })
      }
    },
  })

  const [uiStream, persistenceStream] = stream.tee()
  watchPendingApprovalPersistence({
    conversationId: chatId,
    latestAssistant: latest?.role === 'assistant' ? latest : undefined,
    model: label,
    stream: persistenceStream,
    identity: turnIdentity,
    turn: responseTurn,
  })
  return uiStream
}
