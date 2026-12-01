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
import { createResponseUIStream, staticAssistantStream } from './chat-stream-adapter'
import {
  buildAssistantTextMessage,
  createChatTurnLifecycle,
  resolveTurnQuestion,
} from './chat-turn-lifecycle'
import { chatTurnPolicy } from './chat-turn-policy'
import { resolveLanguageModel, type LanguageModelSelection } from './provider'

export { CHAT_NO_REPLY_FALLBACK } from './chat-stream-adapter'
export { uiMessageText } from './ui-message-utils'

const MAX_OUTPUT_TOKENS = 8192

export interface ChatTransportOptions {
  modelSelection?: LanguageModelSelection | null
  onConversationTitleUpdated?: (conversationId: string) => void
  /** Brain path of the workspace that created this transport. */
  expectedDatabasePath?: string
}

function responseMessageIdForTurn(messages: readonly UIMessage[]): string {
  const latest = messages[messages.length - 1]
  return latest?.role === 'assistant' ? latest.id : createChatId()
}

async function loadChatContext(): Promise<{ system: string }> {
  const today = localDateString()
  const overview = await loadChatBrainOverview().catch(() => null)
  return { system: buildChatSystemPrompt({ today, overview }) }
}

function contextWindowForModel(label: string): number {
  const separator = label.indexOf('/')
  if (separator <= 0 || separator === label.length - 1) return DEFAULT_CONTEXT_WINDOW
  const provider = aiProviderIdSchema.safeParse(label.slice(0, separator))
  return provider.success
    ? modelContextWindow(provider.data, label.slice(separator + 1))
    : DEFAULT_CONTEXT_WINDOW
}

export function createChatTransport(options: ChatTransportOptions = {}): ChatTransport<UIMessage> {
  return {
    async sendMessages({ trigger, chatId, messageId, messages, abortSignal }) {
      const lifecycle = createChatTurnLifecycle({
        trigger,
        chatId,
        ...(abortSignal ? { abortSignal } : {}),
      })
      let responseId = trigger === 'regenerate-message' ? null : responseMessageIdForTurn(messages)
      let responseModel: string | null = null

      try {
        const turnIdentity = await activeDatabaseIdentity()
        lifecycle.setIdentity(turnIdentity)
        if (
          options.expectedDatabasePath &&
          turnIdentity.databasePath !== options.expectedDatabasePath
        ) {
          throw {
            kind: 'stale',
            message: 'The active brain changed before this Chat turn could start.',
          }
        }
        const { shouldGenerateTitle, titleUserText } = await resolveTurnQuestion(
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

        const [{ model, label }, { system }] = await Promise.all([
          resolveLanguageModel(options.modelSelection),
          loadChatContext(),
        ])
        responseModel = label
        await assertActiveDatabaseIdentity(turnIdentity)
        const contextWindow = contextWindowForModel(label)
        const modelMessages = fitChatMessagesToContextWindow(
          await convertToModelMessages(messages),
          { contextWindow, systemPrompt: system },
        )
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
          shouldGenerateTitle,
          titleUserText,
          onConversationTitleUpdated: options.onConversationTitleUpdated,
        })
      } catch (error) {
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
