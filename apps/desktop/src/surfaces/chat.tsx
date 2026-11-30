import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useChat } from '@ai-sdk/react'
import { MessageSquare } from 'lucide-react'
import { z } from 'zod'
import {
  createChatId,
  updateConversationTitle,
  type BrainInfo,
  type ChatMessage,
  type CliAiDetection,
} from '@local-brain/core'
import { lastAssistantMessageIsCompleteWithApprovalResponses, type UIMessage } from 'ai'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Alert } from '../components/alert'
import { Button } from '../components/button'
import { ASK_QUERY_EVENT, ASK_QUERY_STORAGE_KEY } from '../components/command-palette'
import { Loading } from '../components/loading'
import {
  buildChatModelOptions,
  ChatComposer,
  defaultModelValue,
  modelSelectionForValue,
} from '../components/chat/chat-composer'
import { ChatMessageList } from '../components/chat/chat-message-list'
import { messageHasAwaitingToolApproval, type ToolApprovalResponse } from '../components/chat/chat-tool-chip'
import { ThreadSwitcher } from '../components/chat/thread-switcher'
import { handleChatToolApprovalResponse } from '../lib/ai/chat-approval'
import { createChatTransport } from '../lib/ai/chat-transport'
import {
  ACTIVE_BRAIN_KEY,
  invalidateChatTurnQueries,
  useCliAiDetection,
  useConversations,
  useDeleteConversation,
  useMessages,
  useModelSettings,
} from '../lib/queries'
import { useRouter } from '../routing/router'

const uiMessageSchema = z
  .object({
    id: z.string(),
    role: z.enum(['system', 'user', 'assistant']),
    parts: z.array(z.record(z.string(), z.unknown())),
  })
  .passthrough()

function fallbackMessage(message: ChatMessage): UIMessage {
  return {
    id: message.id,
    role: message.role,
    parts: [{ type: 'text', text: message.contentText, state: 'done' }],
  }
}

function toUiMessage(message: ChatMessage): UIMessage {
  const parsed = uiMessageSchema.safeParse(message.uiMessageJson)
  return parsed.success ? (parsed.data as unknown as UIMessage) : fallbackMessage(message)
}

function persistedMessages(messages: ChatMessage[] | undefined): UIMessage[] {
  return (messages ?? []).map(toUiMessage)
}

function streamingMessageHasContent(message: UIMessage | undefined): boolean {
  if (!message || message.role !== 'assistant') return false
  return message.parts.some((p) => {
    const part = p as Record<string, unknown>
    const type = String(part['type'] ?? '')
    const text = String(part['text'] ?? '')
    return (
      ((type === 'text' || type === 'reasoning') && text.length > 0) ||
      type.startsWith('tool-')
    )
  })
}

function readPendingAskQuery(): string | null {
  if (typeof window === 'undefined') return null
  const urlQuery = new URLSearchParams(window.location.search).get('q')?.trim() || null
  if (urlQuery) return urlQuery
  try {
    return window.sessionStorage.getItem(ASK_QUERY_STORAGE_KEY)?.trim() || null
  } catch {
    return null
  }
}

function clearPendingAskQuery(): void {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  if (params.has('q')) {
    params.delete('q')
    const nextSearch = params.toString()
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`
    window.history.replaceState(window.history.state, '', nextUrl)
  }
  try {
    window.sessionStorage.removeItem(ASK_QUERY_STORAGE_KEY)
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

export function ChatSurface({ conversationId }: { conversationId: string | undefined }): ReactNode {
  const [draftConversationId, setDraftConversationId] = useState(() => createChatId())
  const [hydratedConversationId, setHydratedConversationId] = useState<string | null>(null)
  const [selectedModelValue, setSelectedModelValue] = useState<string | null>(null)
  const [pendingAskQuery, setPendingAskQuery] = useState<string | null>(() => readPendingAskQuery())
  const chatId = conversationId ?? draftConversationId
  const storedMessages = useMessages(conversationId)
  const conversations = useConversations()
  const modelSettings = useModelSettings()
  const cliDetection = useCliAiDetection()
  const queryClient = useQueryClient()
  const deleteConversation = useDeleteConversation()
  const renameConversation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      updateConversationTitle(id, title),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat-conversations'] })
    },
  })
  const { navigate } = useRouter()
  const chatModelOptions = useMemo(
    () => buildChatModelOptions(cliDetection.data, modelSettings.data),
    [cliDetection.data, modelSettings.data],
  )
  const effectiveModelValue = useMemo(
    () =>
      selectedModelValue && chatModelOptions.some((o) => o.value === selectedModelValue)
        ? selectedModelValue
        : defaultModelValue(modelSettings.data, cliDetection.data, chatModelOptions),
    [chatModelOptions, cliDetection.data, modelSettings.data, selectedModelValue],
  )
  const modelSelection = useMemo(
    () => modelSelectionForValue(chatModelOptions, effectiveModelValue),
    [chatModelOptions, effectiveModelValue],
  )
  const expectedDatabasePath = queryClient.getQueryData<BrainInfo>(ACTIVE_BRAIN_KEY)?.databasePath
  const transport = useMemo(() => createChatTransport({
    modelSelection,
    ...(expectedDatabasePath ? { expectedDatabasePath } : {}),
    onConversationTitleUpdated: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat-conversations'] })
    },
  }), [expectedDatabasePath, modelSelection, queryClient])
  const initialMessages = useMemo(() => persistedMessages(storedMessages.data), [storedMessages.data])
  const [draft, setDraft] = useState('')
  const [executingApprovalCount, setExecutingApprovalCount] = useState(0)
  const executingApprovalCountRef = useRef(0)
  const sendAutomaticallyWhen = useCallback<typeof lastAssistantMessageIsCompleteWithApprovalResponses>(
    (options) =>
      executingApprovalCountRef.current === 0 &&
      lastAssistantMessageIsCompleteWithApprovalResponses(options),
    [],
  )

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

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  useEffect(() => {
    // `useChat` does not abort on unmount. A brain switch remounts this surface,
    // so explicitly stop the old turn before any later tool call can read the
    // newly active brain.
    return () => {
      void stop?.()
    }
  }, [stop])

  const setChatMessages = useCallback((nextMessages: UIMessage[]) => {
    messagesRef.current = nextMessages
    setMessages(nextMessages)
  }, [setMessages])

  const incrementExecutingApprovalCount = useCallback((): void => {
    const nextCount = executingApprovalCountRef.current + 1
    executingApprovalCountRef.current = nextCount
    setExecutingApprovalCount(nextCount)
  }, [])

  const decrementExecutingApprovalCount = useCallback((): void => {
    const nextCount = Math.max(0, executingApprovalCountRef.current - 1)
    executingApprovalCountRef.current = nextCount
    setExecutingApprovalCount(nextCount)
  }, [])

  const handleToolApprovalResponse = useCallback(async (
    response: ToolApprovalResponse,
  ): Promise<void> => {
    if (response.approved) incrementExecutingApprovalCount()
    try {
      await handleChatToolApprovalResponse(response, {
        chatId,
        getMessages: () => messagesRef.current,
        queryClient,
        setMessages: setChatMessages,
        addToolApprovalResponse,
        ...(expectedDatabasePath ? { expectedDatabasePath } : {}),
      })
    } catch {
      // The handler keeps stale approvals visible and retryable. Any remaining
      // storage failure must not escape the event callback as an unhandled promise.
    } finally {
      if (response.approved) decrementExecutingApprovalCount()
    }
  }, [
    addToolApprovalResponse,
    chatId,
    decrementExecutingApprovalCount,
    expectedDatabasePath,
    incrementExecutingApprovalCount,
    queryClient,
    setChatMessages,
  ])

  useEffect(() => {
    if (!conversationId) setHydratedConversationId(null)
  }, [conversationId])

  useEffect(() => {
    if (!conversationId || hydratedConversationId === conversationId || status !== 'ready' || !storedMessages.data) return
    setChatMessages(initialMessages)
    setHydratedConversationId(conversationId)
  }, [conversationId, hydratedConversationId, initialMessages, setChatMessages, status, storedMessages.data])

  const hasAvailableCli = Boolean(
    cliDetection.data && (cliDetection.data.claude.available || cliDetection.data.codex.available),
  )
  const providerSetupState =
    modelSettings.isPending || cliDetection.isPending ? 'loading'
      : modelSettings.isError || cliDetection.isError ? 'error'
        : hasAvailableCli ? 'ready' : 'missing'
  const pending = status === 'submitted' || status === 'streaming'
  const conversationHydrated = !conversationId || hydratedConversationId === conversationId
  const historyUnavailable = Boolean(conversationId && storedMessages.isError)
  const waitingForHydration = Boolean(conversationId && !conversationHydrated && !historyUnavailable)
  const composerPending = pending || waitingForHydration || historyUnavailable ||
    executingApprovalCount > 0 || messages.some(messageHasAwaitingToolApproval)

  // Show the generic Thinking indicator only before the first assistant content arrives.
  const lastMessage = messages[messages.length - 1]
  const showThinking =
    status === 'submitted' || (status === 'streaming' && !streamingMessageHasContent(lastMessage))

  // The streaming message id — last message while streaming, null otherwise.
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
        void queryClient.invalidateQueries({ queryKey: ['chat-conversations'] })
        void queryClient.invalidateQueries({ queryKey: ['chat-messages', chatId] })
      } catch {
        if (restoreDraftOnError) setDraft(text)
      }
    },
    [chatId, composerPending, conversationId, navigate, queryClient, sendMessage],
  )

  // Listen for in-place Ask handoffs (e.g., pressing ⌘K -> ⌘↵ while already on /chat).
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onAskQuery = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail
      const nextQuery = typeof detail === 'string' ? detail.trim() : ''
      if (!nextQuery) return
      clearPendingAskQuery()
      startNewChat()
      setPendingAskQuery(nextQuery)
    }
    window.addEventListener(ASK_QUERY_EVENT, onAskQuery)
    return () => window.removeEventListener(ASK_QUERY_EVENT, onAskQuery)
  }, [startNewChat])

  // Auto-submit a `?q=...` query handoff once (on a fresh thread), clearing the
  // URL parameter so reloads never re-submit it.
  useEffect(() => {
    if (!pendingAskQuery) return
    if (providerSetupState === 'missing' || providerSetupState === 'error') {
      clearPendingAskQuery()
      setPendingAskQuery(null)
      return
    }
    if (providerSetupState !== 'ready' || composerPending) return

    if (conversationId) {
      startNewChat()
      return
    }

    const queryToSend = pendingAskQuery
    clearPendingAskQuery()
    setPendingAskQuery(null)
    void submitMessageText(queryToSend, true)
  }, [
    composerPending,
    conversationId,
    pendingAskQuery,
    providerSetupState,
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
  const showInitialLoading = waitingForHydration
  const hasSavedHistory = Boolean(conversationId && (displayedMessages.length > 0 || showInitialLoading))
  const openAiSettings = (): void => navigate({ kind: 'settings', section: 'ai-providers' })
  let chatContent: ReactNode
  if (providerSetupState === 'loading' && !hasSavedHistory) {
    chatContent = (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <Loading />
      </div>
    )
  } else if (providerSetupState === 'error' && !hasSavedHistory) {
    chatContent = <ProviderSettingsError onConfigure={openAiSettings} />
  } else if (providerSetupState === 'missing' && !hasSavedHistory) {
    chatContent = (
      <ConfigureProviderPrompt detection={cliDetection.data} onConfigure={openAiSettings} />
    )
  } else {
    chatContent = (
      <>
        {historyUnavailable ? (
          <Alert variant="error" className="mx-auto mb-3 w-full max-w-3xl">
            Could not load this chat history.
          </Alert>
        ) : null}
        {showInitialLoading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <Loading />
          </div>
        ) : (
          <ChatMessageList
            key={chatId}
            messages={displayedMessages}
            streamingMessageId={streamingMessageId}
            showThinking={showThinking}
            disabled={composerPending || providerSetupState !== 'ready'}
            onSelectStarter={(prompt) => void submitMessageText(prompt, true)}
            onToolApprovalResponse={handleToolApprovalResponse}
          />
        )}
        {error ? (
          <Alert variant="error" className="mx-auto mb-3 w-full max-w-3xl">
            {error.message}
          </Alert>
        ) : null}
        {providerSetupState === 'ready' ? (
          <ChatComposer
            draft={draft}
            modelOptions={chatModelOptions}
            pending={composerPending}
            selectedModelValue={effectiveModelValue}
            setDraft={setDraft}
            setSelectedModelValue={setSelectedModelValue}
            onSubmit={onSubmit}
          />
        ) : providerSetupState === 'loading' ? null : (
          <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
            <span>
              {providerSetupState === 'error'
                ? 'Could not check local AI CLI settings. Sending is unavailable until detection succeeds.'
                : 'No signed-in Claude CLI or Codex CLI is available. Sign in to continue this chat.'}
            </span>
            <Button size="sm" variant="outline" onClick={openAiSettings}>
              Open AI settings
            </Button>
          </div>
        )}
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
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {chatContent}
      </div>
    </div>
  )
}

function ProviderSettingsError({ onConfigure }: { onConfigure: () => void }): ReactNode {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        <Alert variant="error">Could not check local AI CLI settings.</Alert>
        <Button className="mt-5" variant="outline" onClick={onConfigure}>
          Open AI settings
        </Button>
      </div>
    </div>
  )
}

function unauthenticatedCliHint(detection: CliAiDetection | undefined): string | null {
  if (!detection) return null
  const claude = detection.claude.installed && !detection.claude.authenticated
  const codex = detection.codex.installed && !detection.codex.authenticated
  if (claude && codex) return 'Run `claude auth login` or `codex login` in your terminal to sign in.'
  if (claude) return 'Claude CLI is installed — run `claude auth login` in your terminal.'
  if (codex) return 'Codex CLI is installed — run `codex login` in your terminal.'
  return null
}

function ConfigureProviderPrompt({
  detection,
  onConfigure,
}: { detection: CliAiDetection | undefined; onConfigure: () => void }): ReactNode {
  const loginHint = unauthenticatedCliHint(detection)
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        <MessageSquare aria-hidden strokeWidth={1.5} className="size-8 text-muted-foreground" />
        <h2 className="mt-4 text-lg font-semibold text-foreground">Chat with your local brain</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Install and sign in to Claude CLI or Codex CLI to start chatting. Local Brain
          auto-detects your CLI subscription with no API keys required.
        </p>
        {loginHint ? (
          <p className="mt-3 rounded-md border border-border bg-secondary/50 px-3 py-1.5 font-mono text-[11px] text-foreground">
            {loginHint}
          </p>
        ) : null}
        <Button className="mt-5" variant="primary" onClick={onConfigure}>
          Open AI settings
        </Button>
      </div>
    </div>
  )
}
