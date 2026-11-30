import {
  convertToModelMessages,
  createUIMessageStream,
  stepCountIs,
  streamText,
  type ChatTransport,
  type UIMessage,
} from 'ai'
import {
  activeDatabaseIdentity,
  assertActiveDatabaseIdentity,
  buildChatTools,
  createChatId,
  fitChatMessagesToContextWindow,
  isAppError,
  type DatabaseIdentity,
} from '@local-brain/core'
import { generateAndPersistConversationTitle } from './conversation-title'
import {
  rememberChatApprovalDatabaseIdentity,
  revokeChatApprovalDatabaseIdentities,
  type ChatApprovalLease,
} from './chat-approval'
import {
  beginAssistantPersistenceTurn,
  finishAssistantPersistenceTurn,
  persistAssistantForTurn,
  prepareRegenerationTurn,
  rollbackRegeneratedAssistantForTurn,
  type AssistantPersistenceTurn,
} from './chat-persistence'
import {
  abortedEmptyStream,
  assistantMessage,
  contextWindowForModel,
  isAbortFailure,
  loadChatContext,
  messageHasPendingApproval,
  questionForTurn,
  responseMessageIdForTurn,
  staticAssistantStream,
  uiMessageText,
  watchPendingApprovalPersistence,
} from './chat-transport-helpers'
import { resolveLanguageModel, type LanguageModelSelection } from './provider'
import { chatTurnPolicy } from './chat-turn-policy'
import { errorMessage } from '../utils'

export { uiMessageText } from './chat-transport-helpers'

const MAX_OUTPUT_TOKENS = 8192
/** Backstop for an empty/tool-only provider completion. */
export const CHAT_NO_REPLY_FALLBACK =
  'I couldn’t finish answering from the records I gathered. Try narrowing the question or asking again.'

export interface ChatTransportOptions {
  modelSelection?: LanguageModelSelection | null
  /** Lazy getter evaluated on each turn so a stable transport reflects model changes. */
  getModelSelection?: () => LanguageModelSelection | null
  onConversationTitleUpdated?: (conversationId: string) => void
  /** Invoked when a turn completes with the exact conversation id that finished. */
  onTurnFinished?: (conversationId: string) => void
  /** Brain path of the workspace that created this transport. */
  expectedDatabasePath?: string
  /** Lazy getter evaluated on each turn so a stable transport tracks resolved brain path. */
  getExpectedDatabasePath?: () => string | undefined
}

export function createChatTransport(options: ChatTransportOptions = {}): ChatTransport<UIMessage> {
  return {
    async sendMessages({ trigger, chatId, messageId, messages, abortSignal }) {
      let responseFailed = abortSignal?.aborted ?? false
      let rollbackDisabled = false
      let identity: DatabaseIdentity | null = null
      let assistantTurn: AssistantPersistenceTurn | null = null
      let rollbackPromise: Promise<void> | null = null
      let persistenceOwnershipFinished = false
      const finishPersistenceOwnership = (turn: AssistantPersistenceTurn): void => {
        if (persistenceOwnershipFinished) return
        persistenceOwnershipFinished = true
        finishAssistantPersistenceTurn(turn)
      }
      const startRegenerationRollback = (): Promise<void> | null => {
        if (trigger !== 'regenerate-message' || rollbackDisabled || !identity || !assistantTurn) {
          return null
        }
        if (!rollbackPromise) {
          const rollbackIdentity = identity
          const rollbackTurn = assistantTurn
          rollbackPromise = rollbackRegeneratedAssistantForTurn(
            chatId,
            rollbackIdentity,
            rollbackTurn,
          ).finally(() => finishPersistenceOwnership(rollbackTurn))
          void rollbackPromise.catch(() => undefined)
        }
        return rollbackPromise
      }
      const responseApprovalLeases = new Map<string, ChatApprovalLease>()
      const revokeResponseApprovals = (): void => {
        if (trigger !== 'regenerate-message' || rollbackDisabled) return
        if (!revokeChatApprovalDatabaseIdentities([...responseApprovalLeases.values()])) {
          rollbackDisabled = true
        }
      }
      const handleAbort = (): void => {
        responseFailed = true
        revokeResponseApprovals()
        startRegenerationRollback()
      }
      let abortListenerAttached = false
      if (abortSignal && !abortSignal.aborted) {
        abortSignal.addEventListener('abort', handleAbort, { once: true })
        abortListenerAttached = true
        if (abortSignal.aborted) handleAbort()
      }
      const removeAbortListener = (): void => {
        if (!abortSignal || !abortListenerAttached) return
        abortSignal.removeEventListener('abort', handleAbort)
        abortListenerAttached = false
      }
      const finishEarlyAbort = async (): Promise<ReturnType<typeof abortedEmptyStream>> => {
        removeAbortListener()
        revokeResponseApprovals()
        if (trigger === 'regenerate-message') {
          await startRegenerationRollback()?.catch(() => undefined)
        }
        if (assistantTurn) finishPersistenceOwnership(assistantTurn)
        return abortedEmptyStream()
      }

      let responseId = trigger === 'regenerate-message' ? null : responseMessageIdForTurn(messages)
      let responseModel: string | null = null
      try {
        if (abortSignal?.aborted) return await finishEarlyAbort()

        const turnIdentity = await activeDatabaseIdentity()
        identity = turnIdentity
        const expectedDatabasePath = options.getExpectedDatabasePath
          ? options.getExpectedDatabasePath()
          : options.expectedDatabasePath
        if (expectedDatabasePath && turnIdentity.databasePath !== expectedDatabasePath) {
          throw {
            kind: 'stale',
            message: 'The active brain changed before this Chat turn could start.',
          }
        }
        if (abortSignal?.aborted) return await finishEarlyAbort()

        const { shouldGenerateTitle, titleUserText } = await questionForTurn(
          trigger,
          chatId,
          messages,
          turnIdentity,
        )

        if (trigger === 'regenerate-message') {
          const regeneration = await prepareRegenerationTurn(chatId, messageId, turnIdentity)
          responseId = regeneration.target.id
          responseModel = regeneration.target.model
          assistantTurn = regeneration.turn
          if (responseFailed) startRegenerationRollback()
        } else {
          if (!responseId) throw new Error('Chat could not create an assistant response id.')
          assistantTurn = await beginAssistantPersistenceTurn(chatId, responseId, turnIdentity, null)
        }
        if (abortSignal?.aborted) return await finishEarlyAbort()

        const modelSelection = options.getModelSelection
          ? options.getModelSelection()
          : options.modelSelection
        const [{ model, label }, { system }] = await Promise.all([
          resolveLanguageModel(modelSelection),
          loadChatContext(),
        ])
        responseModel = label
        if (abortSignal?.aborted) return await finishEarlyAbort()

        await assertActiveDatabaseIdentity(turnIdentity)
        const contextWindow = contextWindowForModel(label)
        const modelMessages = fitChatMessagesToContextWindow(
          await convertToModelMessages(messages),
          { contextWindow, systemPrompt: system },
        )
        if (abortSignal?.aborted) return await finishEarlyAbort()

        await assertActiveDatabaseIdentity(turnIdentity)
        if (!responseId || !assistantTurn) {
          throw new Error('The assistant message to regenerate is no longer available.')
        }
        const turnResponseId = responseId
        const responseTurn = assistantTurn
        const turnPolicy = chatTurnPolicy(messages)
        const toolStepLimit = turnPolicy.toolStepLimit
        const result = streamText({
          model,
          system,
          messages: modelMessages,
          tools: buildChatTools({
            databaseIdentity: turnIdentity,
            ...(turnPolicy.recordDetailBudget
              ? { recordDetailBudget: turnPolicy.recordDetailBudget }
              : {}),
          }),
          stopWhen: stepCountIs(toolStepLimit),
          prepareStep: ({ stepNumber, messages: stepMessages }) => ({
            messages: fitChatMessagesToContextWindow(stepMessages, {
              contextWindow,
              systemPrompt: system,
            }),
            ...(stepNumber >= toolStepLimit - 1 ? { toolChoice: 'none' as const } : {}),
          }),
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          temperature: 0,
          ...(abortSignal ? { abortSignal } : {}),
        })
        const rawStream = result.toUIMessageStream<UIMessage>({
          originalMessages: messages,
          generateMessageId: () => turnResponseId,
        })
        const latest = messages[messages.length - 1]
        const stream = createUIMessageStream<UIMessage>({
          originalMessages: messages,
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
                  let lease = responseApprovalLeases.get(value.approvalId)
                  if (!lease) {
                    lease = rememberChatApprovalDatabaseIdentity(value.approvalId, turnIdentity)
                    responseApprovalLeases.set(value.approvalId, lease)
                  }
                  if (responseFailed) {
                    revokeResponseApprovals()
                    startRegenerationRollback()
                  }
                }
                if (value.type === 'error' || value.type === 'abort') {
                  responseFailed = true
                  revokeResponseApprovals()
                  startRegenerationRollback()
                }
                if (value.type === 'finish' && !hasReplyText && !awaitingApproval && !responseFailed) {
                  const textId = `${turnResponseId}-fallback`
                  writer.write({ type: 'text-start', id: textId })
                  writer.write({ type: 'text-delta', id: textId, delta: CHAT_NO_REPLY_FALLBACK })
                  writer.write({ type: 'text-end', id: textId })
                  hasReplyText = true
                }
                writer.write(value)
              }
            } catch (error) {
              responseFailed = true
              revokeResponseApprovals()
              startRegenerationRollback()
              throw error
            }
          },
          onFinish: async ({ responseMessage, finishReason, isAborted }) => {
            const aborted = isAborted || Boolean(abortSignal?.aborted)
            const status =
              finishReason === 'error'
                ? 'error'
                : messageHasPendingApproval(responseMessage)
                  ? 'streaming'
                  : 'done'
            const failedResponse = aborted || responseFailed || finishReason === 'error'
            try {
              if (failedResponse) revokeResponseApprovals()
              if (trigger === 'regenerate-message' && failedResponse) {
                await startRegenerationRollback()
                return
              }
              await persistAssistantForTurn(
                chatId,
                responseMessage,
                label,
                status,
                finishReason === 'error' ? 'The model response ended with an error.' : null,
                turnIdentity,
                responseTurn,
              )
            } finally {
              removeAbortListener()
              finishPersistenceOwnership(responseTurn)
              options.onTurnFinished?.(chatId)
            }
            const assistantText = uiMessageText(responseMessage)
            if (
              shouldGenerateTitle &&
              finishReason !== 'error' &&
              (!aborted || assistantText.trim().length > 0)
            ) {
              generateAndPersistConversationTitle({
                assistantText,
                conversationId: chatId,
                model,
                onUpdated: options.onConversationTitleUpdated,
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
      } catch (error) {
        if (isAbortFailure(error, abortSignal)) {
          return await finishEarlyAbort()
        }
        removeAbortListener()
        const messageText = errorMessage(error)
        const errorTurn = assistantTurn
        const message = assistantMessage(
          responseId ?? createChatId(),
          `I couldn't answer that yet: ${messageText}`,
        )
        if (
          identity &&
          errorTurn &&
          trigger !== 'regenerate-message' &&
          (!isAppError(error) || error.kind !== 'stale')
        ) {
          const errorIdentity = identity
          await assertActiveDatabaseIdentity(errorIdentity)
            .then(() =>
              persistAssistantForTurn(
                chatId,
                message,
                responseModel,
                'error',
                messageText,
                errorIdentity,
                errorTurn,
              ),
            )
            .catch(() => undefined)
        }
        if (errorTurn) finishPersistenceOwnership(errorTurn)
        return staticAssistantStream(message, 'error')
      }
    },
    reconnectToStream: () => Promise.resolve(null),
  }
}
