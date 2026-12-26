import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { useChat } from '@ai-sdk/react'
import { useQueryClient } from '@tanstack/react-query'
import { lastAssistantMessageIsCompleteWithApprovalResponses, type UIMessage } from 'ai'
import { createChatId, type BrainInfo } from '@local-brain/core'
import {
  attachmentsToFileParts,
  queueChatAttachments,
  readChatAttachments,
  type ChatAttachment,
} from '../lib/ai/chat-attachments'
import { createChatTransport } from '../lib/ai/chat-transport'
import {
  messageHasAwaitingToolApproval,
  streamingMessageHasContent,
} from '../lib/ai/ui-message-utils'
import { ACTIVE_BRAIN_KEY } from '../lib/queries/brains'
import {
  invalidateChatTurnQueries,
  useConversations,
  useDeleteConversation,
  useRenameConversation,
} from '../lib/queries/chat'
import { queryKeys } from '../lib/queries/keys'
import {
  ChatActionsContext,
  ChatAttachmentsContext,
  ChatDraftContext,
  ChatModelContext,
  ChatStateContext,
  ChatSurfaceSyncContext,
} from './chat-session-context'
import { useStoredThread, useThreadHydration } from './chat-session-hydration'
import type {
  ChatSessionActions,
  ChatSessionState,
  ChatSurfaceRouterBridge,
  ChatSurfaceSyncActions,
  PendingAskState,
  ThreadResetOptions,
} from './chat-session-types'
import { readPendingAskQuery } from './pending-ask-query'
import { useChatSessionAutomation } from './use-chat-session-automation'
import { useChatSessionModel } from './use-chat-session-model'
import { useChatToolApproval } from './use-chat-tool-approval'

export {
  useChatActions,
  useChatAttachments,
  useChatDraft,
  useChatModel,
  useChatState,
  useSyncChatSurface,
} from './chat-session-context'
export type {
  ChatModelState,
  ChatSessionActions,
  ChatSessionState,
  ChatSurfaceRouterBridge,
  ProviderSetupState,
} from './chat-session-types'
export { CHAT_IDLE_CUTOFF_MS } from './use-chat-session-automation'

/**
 * Brain-scoped chat session provider. Mounted inside `BrainWorkspace` so
 * navigating away from `/chat` preserves the active thread, unsent draft,
 * queued image attachments, and any in-flight stream, while switching brains
 * unmounts the provider and aborts any active turn.
 */
export function ChatSessionProvider({ children }: { children: ReactNode }): ReactElement {
  const [activeConversationId, setActiveConversationIdState] = useState<string | undefined>(undefined)
  const [draftConversationId, setDraftConversationId] = useState(() => createChatId())
  const [hydratedConversationId, setHydratedConversationId] = useState<string | null>(null)
  const [draft, setDraftState] = useState('')
  const [attachments, setAttachmentsState] = useState<ChatAttachment[]>([])
  const [attachmentProblems, setAttachmentProblems] = useState<readonly string[]>([])
  const [surfaceMountCount, setSurfaceMountCount] = useState(0)
  const [pendingAsk, setPendingAsk] = useState<PendingAskState | null>(null)

  const activeConversationIdRef = useRef<string | undefined>(activeConversationId)
  const draftRef = useRef(draft)
  const attachmentsRef = useRef<ChatAttachment[]>(attachments)
  const sessionCounterRef = useRef(0)
  const autoResumeHandledRef = useRef(false)
  const pendingAskRef = useRef<PendingAskState | null>(pendingAsk)
  pendingAskRef.current = pendingAsk
  const routerBridgeRef = useRef<ChatSurfaceRouterBridge | null>(null)
  const mountedSurfacesRef = useRef(0)

  const chatId = activeConversationId ?? draftConversationId
  const chatIdRef = useRef(chatId)
  chatIdRef.current = chatId

  const { modelState, modelSelectionRef, setSelectedModelValue } = useChatSessionModel()
  const thread = useStoredThread(activeConversationId)
  const conversations = useConversations()
  const queryClient = useQueryClient()
  const deleteConversationMutation = useDeleteConversation()
  const renameConversationMutation = useRenameConversation()

  const setActiveConversationId = useCallback((next: string | undefined): void => {
    activeConversationIdRef.current = next
    setActiveConversationIdState(next)
  }, [])
  const setDraft = useCallback((next: string): void => {
    draftRef.current = next
    setDraftState(next)
  }, [])
  /** Replace the queue, along with what the user should know about files left out of it. */
  const setAttachments = useCallback(
    (next: ChatAttachment[], problems: readonly string[] = []): void => {
      attachmentsRef.current = next
      setAttachmentsState(next)
      setAttachmentProblems(problems)
    },
    [],
  )

  const expectedDatabasePath = queryClient.getQueryData<BrainInfo>(ACTIVE_BRAIN_KEY)?.databasePath
  const expectedDatabasePathRef = useRef(expectedDatabasePath)
  expectedDatabasePathRef.current = expectedDatabasePath

  // Keep transport referentially stable because `@ai-sdk/react`'s `useChat` does
  // not replace `chatRef.current.transport` for the same `chatId`. Lazy getters
  // ensure every turn reads the latest model selection and active brain path.
  const transport = useMemo(
    () =>
      createChatTransport({
        getModelSelection: () => modelSelectionRef.current,
        getExpectedDatabasePath: () => expectedDatabasePathRef.current,
        onConversationTitleUpdated: () => {
          void queryClient.invalidateQueries({ queryKey: queryKeys.chatConversations() })
        },
        onTurnFinished: (finishedChatId) => {
          invalidateChatTurnQueries(queryClient, finishedChatId)
        },
      }),
    [modelSelectionRef, queryClient],
  )

  const messagesRef = useRef<UIMessage[]>([])
  const sendMessageRef = useRef<ReturnType<typeof useChat>['sendMessage']>(async () => undefined)
  const setMessagesRef = useRef<ReturnType<typeof useChat>['setMessages']>(() => undefined)
  const addToolApprovalResponseRef = useRef<ReturnType<typeof useChat>['addToolApprovalResponse']>(
    async () => undefined,
  )
  const setChatMessages = useCallback((nextMessages: UIMessage[]): void => {
    messagesRef.current = nextMessages
    setMessagesRef.current(nextMessages)
  }, [])
  const pendingRef = useRef(false)
  const { executingApprovalCount, executingApprovalCountRef, handleToolApprovalResponse } =
    useChatToolApproval({
      chatIdRef,
      messagesRef,
      turnPendingRef: pendingRef,
      queryClient,
      setChatMessages,
      addToolApprovalResponseRef,
      expectedDatabasePathRef,
    })

  const sendAutomaticallyWhen = useCallback<typeof lastAssistantMessageIsCompleteWithApprovalResponses>(
    (options) =>
      executingApprovalCountRef.current === 0 &&
      lastAssistantMessageIsCompleteWithApprovalResponses(options),
    [executingApprovalCountRef],
  )

  const chat = useChat({
    id: chatId,
    transport,
    messages: thread.messages,
    sendAutomaticallyWhen,
    onFinish: () => invalidateChatTurnQueries(queryClient, chatId),
  })
  const { addToolApprovalResponse, error, messages, sendMessage, setMessages, status, stop } = chat

  messagesRef.current = messages
  sendMessageRef.current = sendMessage
  setMessagesRef.current = setMessages
  addToolApprovalResponseRef.current = addToolApprovalResponse
  const stopRef = useRef(stop)
  stopRef.current = stop
  pendingRef.current = status === 'submitted' || status === 'streaming'
  const renameMutationRef = useRef(renameConversationMutation.mutateAsync)
  renameMutationRef.current = renameConversationMutation.mutateAsync
  const deleteMutationRef = useRef(deleteConversationMutation.mutateAsync)
  deleteMutationRef.current = deleteConversationMutation.mutateAsync

  // Abort any in-flight turn when the brain-scoped provider unmounts (brain switch),
  // never when navigating away from ChatSurface.
  useEffect(() => () => { void stopRef.current?.() }, [])

  const stopActiveTurn = useCallback((): void => {
    if (pendingRef.current) void stopRef.current?.()
  }, [])

  useEffect(() => {
    if (!activeConversationId) setHydratedConversationId(null)
  }, [activeConversationId])

  useThreadHydration({
    activeConversationId, hydratedConversationId, setHydratedConversationId,
    thread, status, messagesRef, setChatMessages,
  })

  const pending = status === 'submitted' || status === 'streaming'
  const conversationHydrated = !activeConversationId || hydratedConversationId === activeConversationId
  const historyUnavailable = Boolean(activeConversationId && thread.isError)
  const waitingForHydration = Boolean(activeConversationId && !conversationHydrated && !historyUnavailable)
  const composerPending =
    pending ||
    waitingForHydration ||
    historyUnavailable ||
    executingApprovalCount > 0 ||
    messages.some(messageHasAwaitingToolApproval)
  const composerPendingRef = useRef(composerPending)
  composerPendingRef.current = composerPending

  const lastMessage = messages[messages.length - 1]
  const showThinking =
    status === 'submitted' || (status === 'streaming' && !streamingMessageHasContent(lastMessage))
  const streamingMessageId = status === 'streaming' ? (lastMessage?.id ?? null) : null
  const displayedMessages = conversationHydrated ? messages : []

  const attachImages = useCallback(async (files: File[]): Promise<void> => {
    if (files.length === 0) return
    const session = sessionCounterRef.current
    const read = await readChatAttachments(files)
    if (session !== sessionCounterRef.current) return
    const queue = queueChatAttachments(attachmentsRef.current, read.attachments)
    setAttachments(queue.attachments, [...read.problems, ...queue.problems])
  }, [setAttachments])

  const removeAttachment = useCallback((id: string): void => {
    setAttachments(attachmentsRef.current.filter((attachment) => attachment.id !== id))
  }, [setAttachments])

  const switchToConversation = useCallback(
    (id: string): void => {
      stopActiveTurn()
      sessionCounterRef.current += 1
      setAttachments([])
      setActiveConversationId(id)
      setHydratedConversationId(null)
    },
    [setActiveConversationId, setAttachments, stopActiveTurn],
  )

  const resetThreadForNewChat = useCallback(
    ({ clearComposer, replaceRoute = false }: ThreadResetOptions): void => {
      stopActiveTurn()
      sessionCounterRef.current += 1
      autoResumeHandledRef.current = true
      const hadActiveConversation = activeConversationIdRef.current !== undefined
      if (clearComposer) {
        setDraft('')
        setAttachments([])
      }
      setChatMessages([])
      setActiveConversationId(undefined)
      setDraftConversationId(createChatId())
      setHydratedConversationId(null)
      // A delete can finish after the user left Chat; their current page is not ours to change.
      const bridge = mountedSurfacesRef.current > 0 ? routerBridgeRef.current : null
      if (
        bridge &&
        (hadActiveConversation ||
          (bridge.route.kind === 'chat' && bridge.route.conversationId !== undefined))
      ) {
        // Pushing over a bare `/chat?q=` entry would ask its question again on Back.
        const reuseEntry =
          replaceRoute || (bridge.route.kind === 'chat' && !bridge.route.conversationId)
        bridge[reuseEntry ? 'replace' : 'navigate']({ kind: 'chat' })
      }
    },
    [setActiveConversationId, setAttachments, setChatMessages, setDraft, stopActiveTurn],
  )

  const startNewChat = useCallback((): void => {
    resetThreadForNewChat({ clearComposer: true })
  }, [resetThreadForNewChat])

  const openConversation = useCallback(
    (id: string): void => {
      autoResumeHandledRef.current = true
      if (activeConversationIdRef.current !== id) switchToConversation(id)
      routerBridgeRef.current?.navigate({ kind: 'chat', conversationId: id })
    },
    [switchToConversation],
  )

  const submitParts = useCallback(
    async ({ parts, fromComposer }: { parts: UIMessage['parts']; fromComposer: boolean }): Promise<void> => {
      if (parts.length === 0 || composerPendingRef.current) return
      const previousDraft = draftRef.current
      const previousAttachments = attachmentsRef.current
      if (fromComposer) {
        setDraft('')
        setAttachments([])
      }
      autoResumeHandledRef.current = true
      const targetChatId = chatIdRef.current
      const hadActiveConversation = activeConversationIdRef.current !== undefined
      try {
        if (!hadActiveConversation) {
          setActiveConversationId(targetChatId)
          setHydratedConversationId(targetChatId)
          routerBridgeRef.current?.replace({ kind: 'chat', conversationId: targetChatId })
        }
        await sendMessageRef.current({ id: createChatId(), role: 'user', parts })
        void queryClient.invalidateQueries({ queryKey: queryKeys.chatConversations() })
        void queryClient.invalidateQueries({ queryKey: queryKeys.chatMessages(targetChatId) })
      } catch {
        if (fromComposer) {
          setDraft(previousDraft)
          setAttachments(previousAttachments)
        }
      }
    },
    [queryClient, setActiveConversationId, setAttachments, setDraft],
  )

  const submitComposer = useCallback(async (): Promise<void> => {
    const text = draftRef.current.trim()
    const queued = attachmentsRef.current
    if ((text.length === 0 && queued.length === 0) || composerPendingRef.current) return
    const parts: UIMessage['parts'] = [
      ...attachmentsToFileParts(queued),
      ...(text.length > 0 ? [{ type: 'text' as const, text }] : []),
    ]
    await submitParts({ parts, fromComposer: true })
  }, [submitParts])

  const submitText = useCallback(
    async (rawText: string): Promise<void> => {
      const text = rawText.trim()
      if (!text || composerPendingRef.current) return
      await submitParts({ parts: [{ type: 'text', text }], fromComposer: false })
    },
    [submitParts],
  )

  const stopSession = useCallback((): void => { void stopRef.current?.() }, [])

  const renameConversation = useCallback(async (id: string, title: string): Promise<void> => {
    await renameMutationRef.current({ id, title })
  }, [])

  const deleteConversation = useCallback(
    async (id: string): Promise<void> => {
      const bridge = routerBridgeRef.current
      const deletingActive =
        id === activeConversationIdRef.current ||
        (bridge?.route.kind === 'chat' && bridge.route.conversationId === id)
      if (deletingActive) stopActiveTurn()
      await deleteMutationRef.current(id)
      if (deletingActive) resetThreadForNewChat({ clearComposer: true, replaceRoute: true })
    },
    [resetThreadForNewChat, stopActiveTurn],
  )

  const updateRouterBridge = useCallback((bridge: ChatSurfaceRouterBridge): void => {
    routerBridgeRef.current = bridge
  }, [])

  const registerSurfaceMount = useCallback((): (() => void) => {
    const queuedAsk = readPendingAskQuery()
    if (queuedAsk) {
      autoResumeHandledRef.current = true
      setPendingAsk((current) =>
        current?.query === queuedAsk ? current : { query: queuedAsk, freshThreadReady: false },
      )
    }
    setSurfaceMountCount((mountedSurfacesRef.current += 1))
    return () => setSurfaceMountCount((mountedSurfacesRef.current -= 1))
  }, [])

  const syncRouteConversation = useCallback(
    (conversationId: string | undefined, initialQuery?: string | undefined): void => {
      const cleanedQuery = initialQuery?.trim() ?? ''
      if (cleanedQuery) {
        autoResumeHandledRef.current = true
        setPendingAsk((current) =>
          current?.query === cleanedQuery
            ? current
            : { query: cleanedQuery, freshThreadReady: false },
        )
        return
      }
      if (conversationId !== undefined) {
        autoResumeHandledRef.current = true
        if (activeConversationIdRef.current !== conversationId) switchToConversation(conversationId)
        return
      }
      const bridge = routerBridgeRef.current
      if (
        activeConversationIdRef.current !== undefined &&
        !pendingAskRef.current &&
        !readPendingAskQuery() &&
        bridge?.route.kind === 'chat' &&
        bridge.route.conversationId === undefined
      ) {
        bridge.replace({ kind: 'chat', conversationId: activeConversationIdRef.current })
      }
    },
    [switchToConversation],
  )

  // Back can reach a thread that was deleted. Writing there would be invisible.
  useEffect(() => {
    if (surfaceMountCount > 0 && activeConversationId && thread.isArchived) {
      resetThreadForNewChat({ clearComposer: false, replaceRoute: true })
    }
  }, [thread.isArchived, activeConversationId, resetThreadForNewChat, surfaceMountCount])

  useChatSessionAutomation({
    surfaceMountCount,
    activeConversationId,
    activeConversationIdRef,
    autoResumeHandledRef,
    pendingAsk,
    setPendingAsk,
    messagesLength: messages.length,
    messagesRef,
    draftLength: draft.length,
    draftRef,
    attachmentsLength: attachments.length,
    attachmentsRef,
    conversationsData: conversations.data,
    conversationsIsSuccess: conversations.isSuccess,
    conversationsIsError: conversations.isError,
    providerSetupState: modelState.providerSetupState,
    waitingForHydration,
    composerPending,
    sessionCounterRef,
    routerBridgeRef,
    setActiveConversationId,
    setHydratedConversationId,
    resetThreadForNewChat,
    submitText,
  })

  const stateValue = useMemo<ChatSessionState>(
    () => ({
      activeConversationId, chatId, hydratedConversationId,
      conversations: conversations.data ?? [],
      messages, displayedMessages, status, error, pending, composerPending,
      conversationHydrated, historyUnavailable, waitingForHydration, showThinking,
      streamingMessageId, attachmentProblems,
      deletingConversation: deleteConversationMutation.isPending,
      renamingConversation: renameConversationMutation.isPending,
    }),
    [
      activeConversationId, attachmentProblems, chatId, composerPending, conversationHydrated, conversations.data,
      deleteConversationMutation.isPending, displayedMessages, error, historyUnavailable,
      hydratedConversationId, messages, pending, renameConversationMutation.isPending,
      showThinking, status, streamingMessageId, waitingForHydration,
    ],
  )
  const actionsValue = useMemo<ChatSessionActions>(
    () => ({
      setDraft, attachImages, removeAttachment, setSelectedModelValue, startNewChat,
      openConversation, submitComposer, submitText, stop: stopSession,
      handleToolApprovalResponse, renameConversation, deleteConversation,
    }),
    [
      attachImages, deleteConversation, handleToolApprovalResponse, openConversation,
      removeAttachment, renameConversation, setDraft, setSelectedModelValue,
      startNewChat, stopSession, submitComposer, submitText,
    ],
  )
  const surfaceSyncValue = useMemo<ChatSurfaceSyncActions>(
    () => ({ updateRouterBridge, registerSurfaceMount, syncRouteConversation }),
    [registerSurfaceMount, syncRouteConversation, updateRouterBridge],
  )

  return (
    <ChatSurfaceSyncContext.Provider value={surfaceSyncValue}>
      <ChatActionsContext.Provider value={actionsValue}>
        <ChatModelContext.Provider value={modelState}>
          <ChatStateContext.Provider value={stateValue}>
            <ChatAttachmentsContext.Provider value={attachments}>
              <ChatDraftContext.Provider value={draft}>{children}</ChatDraftContext.Provider>
            </ChatAttachmentsContext.Provider>
          </ChatStateContext.Provider>
        </ChatModelContext.Provider>
      </ChatActionsContext.Provider>
    </ChatSurfaceSyncContext.Provider>
  )
}
