import {
  convertToModelMessages,
  stepCountIs,
  streamText,
  type ChatTransport,
  type UIMessage,
} from 'ai'
import {
  DEFAULT_CONTEXT_WINDOW,
  activeDatabaseIdentity,
  aiProviderIdSchema,
  assertActiveDatabaseIdentity,
  buildChatSystemPrompt,
  buildChatTools,
  createChatId,
  fitChatMessagesToContextWindow,
  getChatSettings,
  isAppError,
  loadChatBrainOverview,
  localDateString,
  modelContextWindow,
} from '@local-brain/core'
import { errorMessage } from '../utils'
import {
  beginAssistantPersistenceTurn,
  persistAssistantForTurn,
  prepareRegenerationTurn,
} from './chat-persistence'
import {
  abortedEmptyStream,
  createResponseUIStream,
  staticAssistantStream,
} from './chat-stream-adapter'
import {
  buildAssistantTextMessage,
  createChatTurnLifecycle,
  isAbortFailure,
  resolveTurnQuestion,
} from './chat-turn-lifecycle'
import { chatTurnPolicy } from './chat-turn-policy'
import { attachmentNote } from './cli-protocol'
import { resolveLanguageModel, type LanguageModelSelection } from './provider'

export { CHAT_NO_REPLY_FALLBACK } from './chat-stream-adapter'
export { uiMessageText } from './ui-message-utils'

const MAX_OUTPUT_TOKENS = 8192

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

function responseMessageIdForTurn(messages: readonly UIMessage[]): string {
  const latest = messages[messages.length - 1]
  return latest?.role === 'assistant' ? latest.id : createChatId()
}

/**
 * Swap attachments for the note the CLI will receive. Done before the context
 * window is fitted, so undeliverable image bytes cannot crowd out real history.
 */
function describeAttachmentsForCli(messages: readonly UIMessage[]): UIMessage[] {
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) =>
      part.type === 'file'
        ? { type: 'text' as const, text: `${attachmentNote(part.filename, part.mediaType)}\n` }
        : part,
    ),
  }))
}

async function loadChatContext(): Promise<{ system: string }> {
  const today = localDateString()
  const [overview, chatSettings] = await Promise.all([
    loadChatBrainOverview().catch(() => null),
    getChatSettings().catch(() => null),
  ])
  const customSystemPrompt = chatSettings?.systemPrompt ?? ''
  return {
    system: buildChatSystemPrompt({ today, overview, customSystemPrompt }),
  }
}

function contextWindowForModel(label: string): number {
  const separator = label.indexOf('/')
  if (separator <= 0 || separator === label.length - 1) return DEFAULT_CONTEXT_WINDOW
  const provider = aiProviderIdSchema.safeParse(label.slice(0, separator))
  if (!provider.success) return DEFAULT_CONTEXT_WINDOW
  const modelId = label.slice(separator + 1)
  return modelContextWindow(provider.data, modelId === 'default' ? null : modelId)
}

export function createChatTransport(options: ChatTransportOptions = {}): ChatTransport<UIMessage> {
  return {
    async sendMessages({ trigger, chatId, messageId, messages, abortSignal }) {
      const lifecycle = createChatTurnLifecycle({
        trigger,
        chatId,
        ...(abortSignal ? { abortSignal } : {}),
      })
      const abortEarly = async (): Promise<ReturnType<typeof abortedEmptyStream>> => {
        await lifecycle.finishEarlyAbort()
        return abortedEmptyStream()
      }

      let responseId = trigger === 'regenerate-message' ? null : responseMessageIdForTurn(messages)
      let responseModel: string | null = null

      try {
        if (abortSignal?.aborted) return await abortEarly()

        const turnIdentity = await activeDatabaseIdentity()
        lifecycle.setIdentity(turnIdentity)
        const expectedDatabasePath = options.getExpectedDatabasePath
          ? options.getExpectedDatabasePath()
          : options.expectedDatabasePath
        if (expectedDatabasePath && turnIdentity.databasePath !== expectedDatabasePath) {
          throw {
            kind: 'stale',
            message: 'The active brain changed before this Chat turn could start.',
          }
        }
        if (abortSignal?.aborted) return await abortEarly()

        const { replaceableTitle, titleUserText } = await resolveTurnQuestion(
          trigger,
          chatId,
          messages,
          turnIdentity,
        )

        if (trigger === 'regenerate-message') {
          const regeneration = await prepareRegenerationTurn(chatId, messageId, turnIdentity)
          responseId = regeneration.target.id
          responseModel = regeneration.target.model
          lifecycle.setAssistantTurn(regeneration.turn)
        } else {
          if (!responseId) throw new Error('Chat could not create an assistant response id.')
          lifecycle.setAssistantTurn(
            await beginAssistantPersistenceTurn(chatId, responseId, turnIdentity, null),
          )
        }
        if (abortSignal?.aborted) return await abortEarly()

        const modelSelection = options.getModelSelection
          ? options.getModelSelection()
          : options.modelSelection
        const [{ model, label }, { system }] = await Promise.all([
          resolveLanguageModel(modelSelection),
          loadChatContext(),
        ])
        responseModel = label
        if (abortSignal?.aborted) return await abortEarly()

        await assertActiveDatabaseIdentity(turnIdentity)
        const contextWindow = contextWindowForModel(label)
        const modelMessages = fitChatMessagesToContextWindow(
          await convertToModelMessages(describeAttachmentsForCli(messages), {
            // Stopping mid-lookup persists a tool call without a result, which the
            // SDK would otherwise reject on every later turn of the thread.
            ignoreIncompleteToolCalls: true,
          }),
          { contextWindow, systemPrompt: system },
        )
        if (abortSignal?.aborted) return await abortEarly()

        await assertActiveDatabaseIdentity(turnIdentity)
        const responseTurn = lifecycle.getAssistantTurn()
        if (!responseId || !responseTurn) {
          throw new Error('The assistant message to regenerate is no longer available.')
        }

        const turnResponseId = responseId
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
          onError: errorMessage,
        })

        return createResponseUIStream({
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
          ...(abortSignal ? { abortSignal } : {}),
          onConversationTitleUpdated: options.onConversationTitleUpdated,
          onTurnFinished: options.onTurnFinished,
        })
      } catch (error) {
        if (isAbortFailure(error, abortSignal)) {
          return await abortEarly()
        }
        lifecycle.removeAbortListener()
        const messageText = errorMessage(error)
        const errorTurn = lifecycle.getAssistantTurn()
        const errorIdentity = lifecycle.getIdentity()
        const message = buildAssistantTextMessage(
          responseId ?? createChatId(),
          `I couldn't answer that yet: ${messageText}`,
        )
        if (trigger === 'regenerate-message') {
          await lifecycle.startRegenerationRollback()
        } else if (
          errorIdentity &&
          errorTurn &&
          (!isAppError(error) || error.kind !== 'stale')
        ) {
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
        if (errorTurn) lifecycle.finishPersistenceOwnership(errorTurn)
        return staticAssistantStream(message, 'error')
      }
    },
    reconnectToStream: () => Promise.resolve(null),
  }
}
