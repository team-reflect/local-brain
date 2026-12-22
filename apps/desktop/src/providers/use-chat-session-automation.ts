import { useEffect } from 'react'
import type { UIMessage } from 'ai'
import type { ChatConversation } from '@local-brain/core'
import { ASK_QUERY_EVENT } from '../lib/ask-handoff'
import type { ChatAttachment } from '../lib/ai/chat-attachments'
import { uiMessageText } from '../lib/ai/ui-message-utils'
import type {
  ChatSurfaceRouterBridge,
  PendingAskState,
  ProviderSetupState,
  ThreadResetOptions,
} from './chat-session-types'
import { clearPendingAskQuery, readPendingAskQuery } from './pending-ask-query'

/** Resume the latest conversation when idle for at most 6 hours; otherwise start fresh. */
export const CHAT_IDLE_CUTOFF_MS = 6 * 60 * 60 * 1000

/** Return true when the conversation opened with the exact same text-only question. */
function matchesOpeningTextOnlyQuestion(
  messages: readonly UIMessage[],
  query: string,
): boolean {
  const firstUser = messages.find((message) => message.role === 'user')
  if (!firstUser || firstUser.parts.some((part) => part.type === 'file')) return false
  return uiMessageText(firstUser).trim() === query
}

export interface ChatSessionAutomationParams {
  surfaceMountCount: number
  activeConversationId: string | undefined
  activeConversationIdRef: { current: string | undefined }
  autoResumeHandledRef: { current: boolean }
  pendingAsk: PendingAskState | null
  setPendingAsk: (next: PendingAskState | null) => void
  messagesLength: number
  messagesRef: { current: UIMessage[] }
  draftLength: number
  draftRef: { current: string }
  attachmentsLength: number
  attachmentsRef: { current: ChatAttachment[] }
  conversationsData: ChatConversation[] | undefined
  conversationsIsSuccess: boolean
  conversationsIsError: boolean
  providerSetupState: ProviderSetupState
  waitingForHydration: boolean
  composerPending: boolean
  sessionCounterRef: { current: number }
  routerBridgeRef: { current: ChatSurfaceRouterBridge | null }
  setActiveConversationId: (next: string | undefined) => void
  setHydratedConversationId: (next: string | null) => void
  resetThreadForNewChat: (options: ThreadResetOptions) => void
  submitText: (rawText: string) => Promise<void>
}

/** Own Chat's Ask handoff listener, deduplication, and 6-hour idle auto-resume. */
export function useChatSessionAutomation(params: ChatSessionAutomationParams): void {
  const {
    surfaceMountCount,
    activeConversationId,
    activeConversationIdRef,
    autoResumeHandledRef,
    pendingAsk,
    setPendingAsk,
    messagesLength,
    messagesRef,
    draftLength,
    draftRef,
    attachmentsLength,
    attachmentsRef,
    conversationsData,
    conversationsIsSuccess,
    conversationsIsError,
    providerSetupState,
    waitingForHydration,
    composerPending,
    sessionCounterRef,
    routerBridgeRef,
    setActiveConversationId,
    setHydratedConversationId,
    resetThreadForNewChat,
    submitText,
  } = params

  useEffect(() => {
    if (surfaceMountCount === 0 || typeof window === 'undefined') return undefined
    const onAskQuery = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail
      const nextQuery = typeof detail === 'string' ? detail.trim() : ''
      if (!nextQuery) return
      clearPendingAskQuery(routerBridgeRef.current)
      autoResumeHandledRef.current = true
      setPendingAsk({ query: nextQuery, freshThreadReady: false })
    }
    window.addEventListener(ASK_QUERY_EVENT, onAskQuery)
    return () => window.removeEventListener(ASK_QUERY_EVENT, onAskQuery)
  }, [autoResumeHandledRef, routerBridgeRef, setPendingAsk, surfaceMountCount])

  useEffect(() => {
    if (surfaceMountCount === 0 || autoResumeHandledRef.current) return
    if (
      activeConversationId !== undefined ||
      pendingAsk !== null ||
      readPendingAskQuery() !== null ||
      messagesLength > 0 ||
      draftLength > 0 ||
      attachmentsLength > 0 ||
      draftRef.current.length > 0 ||
      attachmentsRef.current.length > 0 ||
      conversationsIsError
    ) {
      autoResumeHandledRef.current = true
      return
    }
    if (!conversationsIsSuccess) return

    autoResumeHandledRef.current = true
    const latest = conversationsData?.[0]
    if (!latest) return
    const updatedMs = Date.parse(latest.updatedAt)
    if (Number.isFinite(updatedMs) && Date.now() - updatedMs <= CHAT_IDLE_CUTOFF_MS) {
      sessionCounterRef.current += 1
      setActiveConversationId(latest.id)
      setHydratedConversationId(null)
      routerBridgeRef.current?.replace({ kind: 'chat', conversationId: latest.id })
    }
  }, [
    activeConversationId,
    attachmentsLength,
    attachmentsRef,
    autoResumeHandledRef,
    conversationsData,
    conversationsIsError,
    conversationsIsSuccess,
    draftLength,
    draftRef,
    messagesLength,
    pendingAsk,
    routerBridgeRef,
    sessionCounterRef,
    setActiveConversationId,
    setHydratedConversationId,
    surfaceMountCount,
  ])

  useEffect(() => {
    if (surfaceMountCount === 0 || !pendingAsk) return
    if (providerSetupState === 'missing' || providerSetupState === 'error') {
      clearPendingAskQuery(routerBridgeRef.current)
      setPendingAsk(null)
      return
    }
    if (providerSetupState !== 'ready' || waitingForHydration) return

    if (!pendingAsk.freshThreadReady) {
      if (matchesOpeningTextOnlyQuestion(messagesRef.current, pendingAsk.query)) {
        clearPendingAskQuery(routerBridgeRef.current)
        setPendingAsk(null)
        const bridge = routerBridgeRef.current
        if (
          bridge &&
          activeConversationIdRef.current !== undefined &&
          bridge.route.kind === 'chat' &&
          bridge.route.conversationId !== activeConversationIdRef.current
        ) {
          bridge.replace({ kind: 'chat', conversationId: activeConversationIdRef.current })
        }
        return
      }
      if (composerPending) return
      if (activeConversationIdRef.current !== undefined || messagesRef.current.length > 0) {
        resetThreadForNewChat({ clearComposer: false })
        setPendingAsk({ query: pendingAsk.query, freshThreadReady: true })
        return
      }
    }

    if (composerPending) return
    const queryToSend = pendingAsk.query
    clearPendingAskQuery(routerBridgeRef.current)
    setPendingAsk(null)
    void submitText(queryToSend)
  }, [
    activeConversationIdRef,
    composerPending,
    messagesRef,
    pendingAsk,
    providerSetupState,
    resetThreadForNewChat,
    routerBridgeRef,
    setPendingAsk,
    submitText,
    surfaceMountCount,
    waitingForHydration,
  ])
}
