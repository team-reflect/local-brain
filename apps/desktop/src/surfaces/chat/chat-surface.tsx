import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import { useChat } from '@ai-sdk/react'
import { createChatId, type ChatMessage } from '@local-brain/core'
import type { UIMessage } from 'ai'
import { useQueryClient } from '@tanstack/react-query'
import { Alert } from '../../components/alert'
import { ChatComposer } from '../../components/chat/chat-composer'
import { ChatMessageList } from '../../components/chat/chat-message-list'
import { ThreadSwitcher } from '../../components/chat/thread-switcher'
import { Loading } from '../../components/loading'
import { createChatTransport } from '../../lib/ai/chat-transport'
import {
  messageHasAwaitingToolApproval,
  parsePersistedUiMessage,
  streamingMessageHasContent,
} from '../../lib/ai/ui-message-utils'
import {
  invalidateChatTurnQueries,
  queryKeys,
  useActiveBrain,
  useConversations,
  useDeleteConversation,
  useMessages,
  useModelSettings,
  useModelStatus,
  useRenameConversation,
} from '../../lib/queries'
import { useRouter } from '../../routing/router'
import { ConfigureProviderPrompt, ProviderSettingsError } from './provider-setup-gate'
import { useChatApprovalQueue, type ChatApprovalBridge } from './use-chat-approval-queue'
import { useChatModelSelection } from './use-chat-model-selection'

function fallbackMessage(message: ChatMessage): UIMessage {
  return {
    id: message.id,
    role: message.role,
    parts: [{ type: 'text', text: message.contentText, state: 'done' }],
  }
}

function persistedMessages(messages: ChatMessage[] | undefined): UIMessage[] {
  return (messages ?? []).map((msg) => parsePersistedUiMessage(msg.uiMessageJson) ?? fallbackMessage(msg))
}

export function ChatSurface({
  conversationId,
  initialQuery,
}: {
  conversationId: string | undefined
  initialQuery?: string | undefined
}): ReactNode {
  const [draftConversationId, setDraftConversationId] = useState(() => createChatId())
  const [hydratedConversationId, setHydratedConversationId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  const chatId = conversationId ?? draftConversationId
  const activeBrain = useActiveBrain()
  const storedMessages = useMessages(conversationId)
  const conversations = useConversations()
  const modelSettings = useModelSettings()
  const modelStatus = useModelStatus()
  const queryClient = useQueryClient()
  const deleteConversation = useDeleteConversation()
  const renameConversation = useRenameConversation()
  const router = useRouter()
  const { navigate, route } = router

  const { chatModelOptions, effectiveModelValue, modelSelection, setSelectedModelValue } =
    useChatModelSelection(modelSettings.data)

  const expectedDatabasePath = activeBrain.data?.databasePath
  const transport = useMemo(
    () =>
      createChatTransport({
        modelSelection,
        ...(expectedDatabasePath ? { expectedDatabasePath } : {}),
        onConversationTitleUpdated: () => {
          void queryClient.invalidateQueries({ queryKey: queryKeys.chatConversations() })
        },
      }),
    [expectedDatabasePath, modelSelection, queryClient],
  )

  const initialMessages = useMemo(
    () => persistedMessages(storedMessages.data),
    [storedMessages.data],
  )

  const approvalBridgeRef = useRef<ChatApprovalBridge | null>(null)
  const { executingApprovalCount, sendAutomaticallyWhen, handleToolApprovalResponse } =
    useChatApprovalQueue({
      chatId,
      bridgeRef: approvalBridgeRef,
      queryClient,
      expectedDatabasePath,
    })

  const chat = useChat({
    id: chatId,
    transport,
    messages: initialMessages,
    sendAutomaticallyWhen,
    onFinish: () => {
      invalidateChatTurnQueries(queryClient, chatId)
    },
  })
  const { addToolApprovalResponse, error, messages, sendMessage, setMessages, status, stop } = chat
  const messagesRef = useRef<UIMessage[]>(messages)

  const setChatMessages = useCallback(
    (nextMessages: UIMessage[]) => {
      messagesRef.current = nextMessages
      setMessages(nextMessages)
    },
    [setMessages],
  )

  useEffect(() => {
    messagesRef.current = messages
    approvalBridgeRef.current = {
      getMessages: () => messagesRef.current,
      setMessages: setChatMessages,
      addToolApprovalResponse,
    }
  }, [addToolApprovalResponse, messages, setChatMessages])

  useEffect(() => {
    // `useChat` does not abort on unmount. A brain switch remounts this surface,
    // so explicitly stop the old turn before any later tool call can read the
    // newly active brain.
    return () => {
      void stop?.()
    }
  }, [stop])

  useEffect(() => {
    if (!conversationId) setHydratedConversationId(null)
  }, [conversationId])

  useEffect(() => {
    if (
      !conversationId ||
      hydratedConversationId === conversationId ||
      status !== 'ready' ||
      !storedMessages.data
    ) {
      return
    }
    setChatMessages(initialMessages)
    setHydratedConversationId(conversationId)
  }, [
    conversationId,
    hydratedConversationId,
    initialMessages,
    setChatMessages,
    status,
    storedMessages.data,
  ])

  const providerClosed =
    modelStatus.data && !modelStatus.data.canRun ? modelStatus.data.reason : null
  const providerSetupState = modelSettings.isPending
    ? 'loading'
    : modelSettings.isError
      ? 'error'
      : modelSettings.data.providers.length === 0
        ? 'missing'
        : 'ready'
  const pending = status === 'submitted' || status === 'streaming'
  const conversationHydrated = !conversationId || hydratedConversationId === conversationId
  const historyUnavailable = Boolean(conversationId && storedMessages.isError)
  const waitingForHydration = Boolean(
    conversationId && !conversationHydrated && !historyUnavailable,
  )
  const composerPending =
    pending ||
    waitingForHydration ||
    historyUnavailable ||
    executingApprovalCount > 0 ||
    messages.some(messageHasAwaitingToolApproval)

  const lastMessage = messages[messages.length - 1]
  const showThinking =
    status === 'submitted' || (status === 'streaming' && !streamingMessageHasContent(lastMessage))
  const streamingMessageId = status === 'streaming' ? (lastMessage?.id ?? null) : null

  const startNewChat = useCallback((): void => {
    const nextConversationId = createChatId()
    setDraft('')
    setChatMessages([])
    setDraftConversationId(nextConversationId)
    setHydratedConversationId(null)
    if (conversationId) {
      navigate({ kind: 'chat' })
    }
  }, [conversationId, navigate, setChatMessages])

  const submitMessageText = useCallback(
    async (rawText: string, restoreDraftOnError = false): Promise<void> => {
      const text = rawText.trim()
      if (!text || composerPending) return
      if (restoreDraftOnError) setDraft('')
      try {
        if (!conversationId) {
          setHydratedConversationId(chatId)
          navigate({ kind: 'chat', conversationId: chatId })
        }
        await sendMessage({
          id: createChatId(),
          role: 'user',
          parts: [{ type: 'text', text }],
        })
        void queryClient.invalidateQueries({ queryKey: queryKeys.chatConversations() })
        void queryClient.invalidateQueries({ queryKey: queryKeys.chatMessages(chatId) })
      } catch {
        if (restoreDraftOnError) setDraft(text)
      }
    },
    [chatId, composerPending, conversationId, navigate, queryClient, sendMessage],
  )

  const routeInitialQuery =
    initialQuery ?? (route.kind === 'chat' ? route.initialQuery : undefined)
  const consumedQueryRef = useRef<string | null>(null)

  const clearRouteInitialQuery = useCallback((): void => {
    const cleanRoute = conversationId
      ? ({ kind: 'chat', conversationId } as const)
      : ({ kind: 'chat' } as const)
    if (typeof router.replace === 'function') {
      router.replace(cleanRoute)
    } else {
      navigate(cleanRoute)
    }
  }, [conversationId, navigate, router])

  // Auto-submit a typed `initialQuery` route handoff once on a fresh thread,
  // replacing the route so reloads and Back never re-submit it.
  useEffect(() => {
    const cleaned = routeInitialQuery?.trim()
    if (!cleaned) {
      consumedQueryRef.current = null
      return
    }
    if (consumedQueryRef.current === cleaned) return
    if (providerSetupState === 'missing' || providerSetupState === 'error') {
      consumedQueryRef.current = cleaned
      clearRouteInitialQuery()
      return
    }
    if (providerSetupState !== 'ready' || composerPending) return

    if (conversationId) {
      startNewChat()
      return
    }

    consumedQueryRef.current = cleaned
    clearRouteInitialQuery()
    void submitMessageText(cleaned, true)
  }, [
    clearRouteInitialQuery,
    composerPending,
    conversationId,
    providerSetupState,
    routeInitialQuery,
    startNewChat,
    submitMessageText,
  ])

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault()
    await submitMessageText(draft, true)
  }

  async function handleRenameConversation(id: string, title: string): Promise<void> {
    await renameConversation.mutateAsync({ id, title })
  }

  async function confirmDeleteConversation(id: string): Promise<void> {
    await deleteConversation.mutateAsync(id)
    if (id === conversationId) {
      setDraft('')
      setChatMessages([])
      setDraftConversationId(createChatId())
      setHydratedConversationId(null)
      navigate({ kind: 'chat' })
    }
  }

  const displayedMessages = conversationHydrated ? messages : []
  let chatContent: ReactNode
  if (providerSetupState === 'loading') {
    chatContent = (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <Loading />
      </div>
    )
  } else if (providerSetupState === 'error') {
    chatContent = (
      <ProviderSettingsError
        onConfigure={() => navigate({ kind: 'settings', section: 'ai-providers' })}
      />
    )
  } else if (providerSetupState === 'missing') {
    chatContent = (
      <ConfigureProviderPrompt
        onConfigure={() => navigate({ kind: 'settings', section: 'ai-providers' })}
      />
    )
  } else {
    chatContent = (
      <>
        {providerClosed ? (
          <Alert className="mx-auto mb-3 w-full max-w-3xl">{providerClosed}</Alert>
        ) : null}
        {historyUnavailable ? (
          <Alert variant="error" className="mx-auto mb-3 w-full max-w-3xl">
            Could not load this chat history.
          </Alert>
        ) : null}
        {waitingForHydration ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <Loading />
          </div>
        ) : (
          <ChatMessageList
            key={chatId}
            messages={displayedMessages}
            streamingMessageId={streamingMessageId}
            showThinking={showThinking}
            disabled={composerPending}
            onSelectStarter={(prompt) => void submitMessageText(prompt, true)}
            onToolApprovalResponse={handleToolApprovalResponse}
          />
        )}
        {error ? (
          <Alert variant="error" className="mx-auto mb-3 w-full max-w-3xl">
            {error.message}
          </Alert>
        ) : null}
        <ChatComposer
          draft={draft}
          modelOptions={chatModelOptions}
          pending={composerPending}
          selectedModelValue={effectiveModelValue}
          setDraft={setDraft}
          setSelectedModelValue={setSelectedModelValue}
          onSubmit={onSubmit}
        />
      </>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ThreadSwitcher
        activeId={conversationId}
        conversations={conversations.data ?? []}
        deleting={deleteConversation.isPending}
        renaming={renameConversation.isPending}
        onNew={startNewChat}
        onOpen={(id) => navigate({ kind: 'chat', conversationId: id })}
        onRename={handleRenameConversation}
        onDelete={confirmDeleteConversation}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{chatContent}</div>
    </div>
  )
}
