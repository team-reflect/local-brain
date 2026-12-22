import type { UIMessage } from 'ai'
import {
  appendChatMessage,
  createChatId,
  createConversation,
  getConversation,
  safeSlice,
  type DatabaseIdentity,
} from '@local-brain/core'
import {
  rememberChatApprovalDatabaseIdentity,
  revokeChatApprovalDatabaseIdentities,
  type ChatApprovalLease,
} from './chat-approval'
import {
  finishAssistantPersistenceTurn,
  rollbackRegeneratedAssistantForTurn,
  type AssistantPersistenceTurn,
} from './chat-persistence'
import { isRecord, uiMessageJson, uiMessageText } from './ui-message-utils'

export interface TurnQuestion {
  /** Placeholder title a generated one may replace, or `null` to keep the stored title. */
  replaceableTitle: string | null
  titleUserText: string
}

interface ConversationState {
  createdConversation: boolean
  title: string | null
}

function titleForQuestion(question: string): string {
  const compact = question.replace(/\s+/g, ' ').trim()
  if (!compact) return 'Chat'
  return compact.length > 60 ? `${safeSlice(compact, 57)}...` : compact
}

async function ensureConversation(
  chatId: string,
  title: string,
  identity: DatabaseIdentity,
): Promise<ConversationState> {
  const existing = await getConversation(chatId, identity)
  if (existing?.archivedAt) {
    throw new Error('This chat was deleted. Start a new chat to continue.')
  }
  if (existing) return { createdConversation: false, title: existing.title }
  await createConversation({ id: chatId, title }, identity)
  return { createdConversation: true, title }
}

/** Build a single-part assistant UIMessage for error or fallback responses. */
export function buildAssistantTextMessage(messageId: string, text: string): UIMessage {
  return {
    id: messageId,
    role: 'assistant',
    parts: [{ type: 'text', text, state: 'done' }],
  }
}

/** Return true when an error or signal represents a user-initiated abort. */
export function isAbortFailure(error: unknown, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted) return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return isRecord(error) && error['name'] === 'AbortError'
}

function titleSeedForMessage(message: UIMessage | undefined): string {
  if (!message) return ''
  const text = uiMessageText(message).trim()
  if (text) return text
  for (const part of message.parts) {
    if (part.type !== 'file') continue
    const filename = typeof part.filename === 'string' ? part.filename.trim() : ''
    return filename || 'Image'
  }
  return ''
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
  const replaceableTitle =
    conversation.createdConversation || conversation.title === titleForQuestion(titleUserText)
      ? conversation.title
      : null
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
  return { replaceableTitle, titleUserText }
}

/** Ensure the conversation exists and persist the submitted user message when applicable. */
export async function resolveTurnQuestion(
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
  const seed = titleSeedForMessage(
    latestUser ?? latest ?? buildAssistantTextMessage(createChatId(), ''),
  )
  await ensureConversation(conversationId, titleForQuestion(seed), identity)
  return { replaceableTitle: null, titleUserText: seed }
}

export interface ChatTurnLifecycle {
  readonly isFailed: () => boolean
  readonly setIdentity: (identity: DatabaseIdentity) => void
  readonly getIdentity: () => DatabaseIdentity | null
  readonly setAssistantTurn: (turn: AssistantPersistenceTurn) => void
  readonly getAssistantTurn: () => AssistantPersistenceTurn | null
  readonly recordApprovalLease: (approvalId: string, identity: DatabaseIdentity) => void
  readonly revokeResponseApprovals: () => void
  readonly startRegenerationRollback: () => Promise<void> | null
  readonly markFailed: () => void
  readonly finishPersistenceOwnership: (turn: AssistantPersistenceTurn) => void
  readonly removeAbortListener: () => void
  readonly finishEarlyAbort: () => Promise<void>
}

/**
 * Coordinates abort handling, regeneration rollback, approval-lease revocation,
 * and persistence-turn ownership for a single Chat transport request.
 */
export function createChatTurnLifecycle({
  trigger,
  chatId,
  abortSignal,
}: {
  trigger: string
  chatId: string
  abortSignal?: AbortSignal
}): ChatTurnLifecycle {
  let responseFailed = abortSignal?.aborted ?? false
  let rollbackDisabled = false
  let identity: DatabaseIdentity | null = null
  let assistantTurn: AssistantPersistenceTurn | null = null
  let rollbackPromise: Promise<void> | null = null
  let persistenceOwnershipFinished = false
  const responseApprovalLeases = new Map<string, ChatApprovalLease>()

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

  const revokeResponseApprovals = (): void => {
    if (trigger !== 'regenerate-message' || rollbackDisabled) return
    if (!revokeChatApprovalDatabaseIdentities([...responseApprovalLeases.values()])) {
      rollbackDisabled = true
    }
  }

  const markFailed = (): void => {
    responseFailed = true
    revokeResponseApprovals()
    startRegenerationRollback()
  }

  let abortListenerAttached = false
  if (abortSignal && !abortSignal.aborted) {
    abortSignal.addEventListener('abort', markFailed, { once: true })
    abortListenerAttached = true
    if (abortSignal.aborted) markFailed()
  }

  const removeAbortListener = (): void => {
    if (!abortSignal || !abortListenerAttached) return
    abortSignal.removeEventListener('abort', markFailed)
    abortListenerAttached = false
  }

  const recordApprovalLease = (approvalId: string, turnIdentity: DatabaseIdentity): void => {
    if (!responseApprovalLeases.has(approvalId)) {
      const lease = rememberChatApprovalDatabaseIdentity(approvalId, turnIdentity)
      responseApprovalLeases.set(approvalId, lease)
    }
    if (responseFailed) {
      revokeResponseApprovals()
      startRegenerationRollback()
    }
  }

  const finishEarlyAbort = async (): Promise<void> => {
    removeAbortListener()
    revokeResponseApprovals()
    if (trigger === 'regenerate-message') {
      await startRegenerationRollback()?.catch(() => undefined)
    }
    if (assistantTurn) finishPersistenceOwnership(assistantTurn)
  }

  return {
    isFailed: () => responseFailed,
    setIdentity: (next) => {
      identity = next
    },
    getIdentity: () => identity,
    setAssistantTurn: (turn) => {
      assistantTurn = turn
      if (responseFailed) startRegenerationRollback()
    },
    getAssistantTurn: () => assistantTurn,
    recordApprovalLease,
    revokeResponseApprovals,
    startRegenerationRollback,
    markFailed,
    finishPersistenceOwnership,
    removeAbortListener,
    finishEarlyAbort,
  }
}
