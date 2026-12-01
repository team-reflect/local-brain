import { createContext, useContext, useEffect, type Context } from 'react'
import type { ChatAttachment } from '../lib/ai/chat-attachments'
import type {
  ChatModelState,
  ChatSessionActions,
  ChatSessionState,
  ChatSurfaceRouterBridge,
  ChatSurfaceSyncActions,
} from './chat-session-helpers'

export const ChatDraftContext = createContext<string | null>(null)
export const ChatAttachmentsContext = createContext<readonly ChatAttachment[] | null>(null)
export const ChatModelContext = createContext<ChatModelState | null>(null)
export const ChatStateContext = createContext<ChatSessionState | null>(null)
export const ChatActionsContext = createContext<ChatSessionActions | null>(null)
export const ChatSurfaceSyncContext = createContext<ChatSurfaceSyncActions | null>(null)

function useRequiredContext<T>(context: Context<T | null>, hookName: string): T {
  const value = useContext(context)
  if (value === null) throw new Error(`${hookName} must be used within a ChatSessionProvider`)
  return value
}

/** Read the unsent composer draft text for the active brain's chat session. */
export function useChatDraft(): string {
  return useRequiredContext(ChatDraftContext, 'useChatDraft')
}

/** Read the queued image attachments for the active brain's chat session. */
export function useChatAttachments(): readonly ChatAttachment[] {
  return useRequiredContext(ChatAttachmentsContext, 'useChatAttachments')
}

/** Read configured models, active model selection, and provider status for Chat. */
export function useChatModel(): ChatModelState {
  return useRequiredContext(ChatModelContext, 'useChatModel')
}

/** Read conversation, message, hydration, and streaming state for Chat. */
export function useChatState(): ChatSessionState {
  return useRequiredContext(ChatStateContext, 'useChatState')
}

/** Read stable control actions for the active brain's chat session. */
export function useChatActions(): ChatSessionActions {
  return useRequiredContext(ChatActionsContext, 'useChatActions')
}

/**
 * Bind a mounted `ChatSurface` to the brain-scoped `ChatSessionProvider`,
 * syncing route state and enabling initial 6-hour idle auto-resume while visible.
 */
export function useSyncChatSurface(
  conversationId: string | undefined,
  routerBridge: ChatSurfaceRouterBridge,
  initialQuery?: string | undefined,
): void {
  const { updateRouterBridge, registerSurfaceMount, syncRouteConversation } = useRequiredContext(
    ChatSurfaceSyncContext,
    'useSyncChatSurface',
  )
  updateRouterBridge(routerBridge)
  useEffect(() => registerSurfaceMount(), [registerSurfaceMount])
  useEffect(() => {
    syncRouteConversation(conversationId, initialQuery)
  }, [conversationId, initialQuery, syncRouteConversation])
}
