import { useEffect, useMemo, useRef } from 'react'
import type { UIMessage } from 'ai'
import { toUiMessage } from '../lib/ai/ui-message-utils'
import { useConversation, useMessages } from '../lib/queries/chat'

/** The active thread as SQLite has it. */
export interface StoredThread {
  messages: UIMessage[]
  /** True once `messages` is a finished read rather than an older cached one. */
  isCurrent: boolean
  isArchived: boolean
  isError: boolean
}

/** Read the active thread's saved messages and whether the thread was deleted. */
export function useStoredThread(conversationId: string | undefined): StoredThread {
  const stored = useMessages(conversationId)
  const conversation = useConversation(conversationId)
  const messages = useMemo(() => (stored.data ?? []).map(toUiMessage), [stored.data])
  return {
    messages,
    isCurrent: stored.data !== undefined && !stored.isFetching && !conversation.isFetching,
    isArchived: Boolean(conversation.data?.archivedAt),
    isError: stored.isError,
  }
}

/** True while the chat still holds exactly the message objects it was given. */
function sameMessages(adopted: readonly UIMessage[] | null, current: readonly UIMessage[]): boolean {
  return (
    adopted?.length === current.length && adopted.every((message, index) => message === current[index])
  )
}

/**
 * Load a reopened thread's saved messages into the live chat. A reply stopped by
 * leaving the thread can be saved after that first read, so newer rows are still
 * adopted until something changes the messages here.
 */
export function useThreadHydration({
  activeConversationId,
  hydratedConversationId,
  setHydratedConversationId,
  thread,
  status,
  messagesRef,
  setChatMessages,
}: {
  activeConversationId: string | undefined
  hydratedConversationId: string | null
  setHydratedConversationId: (next: string | null) => void
  thread: StoredThread
  status: string
  messagesRef: { current: UIMessage[] }
  setChatMessages: (messages: UIMessage[]) => void
}): void {
  const adoptedMessagesRef = useRef<UIMessage[] | null>(null)
  const { messages, isCurrent, isArchived } = thread
  useEffect(() => {
    if (!activeConversationId || status !== 'ready' || !isCurrent || isArchived) return
    if (hydratedConversationId === activeConversationId) {
      const adopted = adoptedMessagesRef.current
      if (adopted === messages || !sameMessages(adopted, messagesRef.current)) return
    }
    adoptedMessagesRef.current = messages
    setChatMessages(messages)
    setHydratedConversationId(activeConversationId)
  }, [
    activeConversationId, hydratedConversationId, isArchived, isCurrent, messages, messagesRef,
    setChatMessages, setHydratedConversationId, status,
  ])
}
