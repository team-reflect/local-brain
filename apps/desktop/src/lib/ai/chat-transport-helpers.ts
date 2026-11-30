import {
  createUIMessageStream,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import {
  DEFAULT_CONTEXT_WINDOW,
  aiProviderIdSchema,
  appendChatMessage,
  buildChatSystemPrompt,
  createChatId,
  createConversation,
  getChatSettings,
  getConversation,
  loadChatBrainOverview,
  localDateString,
  modelContextWindow,
  type DatabaseIdentity,
} from '@local-brain/core'
import { persistAssistantForTurn, type AssistantPersistenceTurn } from './chat-persistence'

export interface TurnQuestion {
  shouldGenerateTitle: boolean
  titleUserText: string
}

interface ConversationState {
  createdConversation: boolean
  title: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract concatenated text content from a UI message's text parts. */
export function uiMessageText(message: UIMessage): string {
  return message.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

/** Deep-clone a UI message into a plain JSON object for SQLite persistence. */
export function uiMessageJson(message: UIMessage): Record<string, unknown> {
  const cloned: unknown = JSON.parse(JSON.stringify(message))
  return isRecord(cloned) ? cloned : {}
}

/** Format a compact fallback conversation title from a user prompt or filename. */
export function titleForQuestion(question: string): string {
  const compact = question.replace(/\s+/g, ' ').trim()
  if (!compact) return 'Chat'
  return compact.length > 60 ? `${compact.slice(0, 57)}...` : compact
}

/** Return true when an error or signal represents a user-initiated abort. */
export function isAbortFailure(error: unknown, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted) return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return isRecord(error) && error['name'] === 'AbortError'
}

/** Build a single-text assistant UI message snapshot. */
export function assistantMessage(messageId: string, text: string): UIMessage {
  return {
    id: messageId,
    role: 'assistant',
    parts: [{ type: 'text', text, state: 'done' }],
  }
}

/** Reuse the trailing assistant message id when continuing, or allocate a fresh id. */
export function responseMessageIdForTurn(messages: readonly UIMessage[]): string {
  const latest = messages[messages.length - 1]
  return latest?.role === 'assistant' ? latest.id : createChatId()
}

/** Emit a single synthetic assistant message as a UI message stream. */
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

/** Return true when an assistant message contains a pending tool approval request. */
export function messageHasPendingApproval(message: UIMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.parts.some((part) => {
      const record = part as Record<string, unknown>
      const approval = record['approval']
      return (
        String(record['type'] ?? '').startsWith('tool-') &&
        record['state'] === 'approval-requested' &&
        isRecord(approval) &&
        typeof approval['id'] === 'string'
      )
    })
  )
}

/** Persist an assistant snapshot as soon as a pending tool approval appears on the stream. */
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
      if (!persistedPendingApproval && messageHasPendingApproval(message)) {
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

function messageHasFileParts(message: UIMessage | undefined): boolean {
  if (!message) return false
  return message.parts.some((part) => part.type === 'file')
}

function firstFileAttachmentName(message: UIMessage | undefined): string | null {
  if (!message) return null
  for (const part of message.parts) {
    if (part.type !== 'file') continue
    const filename = typeof part.filename === 'string' ? part.filename.trim() : ''
    if (filename) return filename
  }
  return null
}

function titleSeedForMessage(message: UIMessage | undefined): string {
  if (!message) return ''
  const text = uiMessageText(message).trim()
  if (text) return text
  if (messageHasFileParts(message)) {
    return firstFileAttachmentName(message) ?? 'Image'
  }
  return ''
}

async function ensureConversation(
  chatId: string,
  title: string,
  identity: DatabaseIdentity,
): Promise<ConversationState> {
  const existing = await getConversation(chatId, identity)
  if (existing) return { createdConversation: false, title: existing.title }
  await createConversation({ id: chatId, title }, identity)
  return { createdConversation: true, title }
}

async function persistLatestUser(
  conversationId: string,
  messages: readonly UIMessage[],
  identity: DatabaseIdentity,
): Promise<TurnQuestion> {
  const latest = messages[messages.length - 1]
  if (!latest || latest.role !== 'user') throw new Error('Chat needs a user message to send.')
  const text = uiMessageText(latest).trim()
  const firstUser = messages.find((message) => message.role === 'user') ?? latest
  const titleUserText = titleSeedForMessage(firstUser)
  const fallbackTitle = titleForQuestion(titleSeedForMessage(latest))
  const conversation = await ensureConversation(conversationId, fallbackTitle, identity)
  const shouldGenerateTitle =
    conversation.createdConversation || conversation.title === titleForQuestion(titleUserText)
  await appendChatMessage(
    {
      id: latest.id,
      conversationId,
      role: 'user',
      contentText: text,
      uiMessageJson: uiMessageJson(latest),
      status: 'done',
    },
    identity,
  )
  return { shouldGenerateTitle, titleUserText }
}

/** Ensure the conversation exists and persist the latest user message on submit turns. */
export async function questionForTurn(
  trigger: string,
  conversationId: string,
  messages: readonly UIMessage[],
  identity: DatabaseIdentity,
): Promise<TurnQuestion> {
  const latest = messages[messages.length - 1]
  const latestUser = messages.filter((message) => message.role === 'user').at(-1)
  if (trigger === 'submit-message' && latest?.role === 'user') {
    return persistLatestUser(conversationId, messages, identity)
  }
  const seed = titleSeedForMessage(latestUser ?? latest)
  await ensureConversation(conversationId, titleForQuestion(seed), identity)
  return { shouldGenerateTitle: false, titleUserText: seed }
}

/** Load the per-turn system prompt from the brain overview and custom chat settings. */
export async function loadChatContext(): Promise<{ system: string }> {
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

/** Look up the configured context window for a `provider/model` label. */
export function contextWindowForModel(label: string): number {
  const separator = label.indexOf('/')
  if (separator <= 0 || separator === label.length - 1) return DEFAULT_CONTEXT_WINDOW
  const provider = aiProviderIdSchema.safeParse(label.slice(0, separator))
  if (!provider.success) return DEFAULT_CONTEXT_WINDOW
  const modelId = label.slice(separator + 1)
  return modelContextWindow(provider.data, modelId === 'default' ? null : modelId)
}
