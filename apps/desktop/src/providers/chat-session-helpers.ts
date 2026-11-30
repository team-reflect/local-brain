import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { UIMessage } from 'ai'
import { z } from 'zod'
import type {
  ChatConversation,
  ChatMessage,
  ChatModelSelection,
  CliAiDetection,
} from '@local-brain/core'
import { ASK_QUERY_EVENT, ASK_QUERY_STORAGE_KEY } from '../components/command-palette'
import {
  buildChatModelOptions,
  defaultModelValue,
  modelSelectionForValue,
  type ChatModelOption,
} from '../components/chat/chat-composer'
import type { ToolApprovalResponse } from '../components/chat/chat-tool-chip'
import { handleChatToolApprovalResponse } from '../lib/ai/chat-approval'
import type { ChatAttachment } from '../lib/ai/chat-attachments'
import type { LanguageModelSelection } from '../lib/ai/provider'
import {
  useChatSettings,
  useCliAiDetection,
  useModelSettings,
  useSetChatModelSelection,
} from '../lib/queries/settings'
import type { Route } from '../routing/route'

/** Resume the latest conversation when idle for at most 6 hours; otherwise start fresh. */
export const CHAT_IDLE_CUTOFF_MS = 6 * 60 * 60 * 1000

/** Lifecycle state of detected local AI CLIs for Chat. */
export type ProviderSetupState = 'loading' | 'error' | 'missing' | 'ready'

/** Model selection and provider-readiness slice of the active brain's chat session. */
export interface ChatModelState {
  modelOptions: readonly ChatModelOption[]
  selectedModelValue: string | null
  modelSelection: LanguageModelSelection | null
  providerSetupState: ProviderSetupState
  cliDetection: CliAiDetection | undefined
}

/** Conversation, message, and streaming state slice of the active brain's chat session. */
export interface ChatSessionState {
  activeConversationId: string | undefined
  chatId: string
  hydratedConversationId: string | null
  conversations: ChatConversation[]
  messages: UIMessage[]
  displayedMessages: UIMessage[]
  status: string
  error: Error | undefined
  pending: boolean
  composerPending: boolean
  conversationHydrated: boolean
  historyUnavailable: boolean
  waitingForHydration: boolean
  showThinking: boolean
  streamingMessageId: string | null
  deletingConversation: boolean
  renamingConversation: boolean
}

/** Stable control actions for the active brain's chat session. */
export interface ChatSessionActions {
  setDraft: (draft: string) => void
  attachImages: (files: File[]) => Promise<void>
  removeAttachment: (id: string) => void
  setSelectedModelValue: (value: string) => void
  startNewChat: () => void
  openConversation: (id: string) => void
  submitComposer: () => Promise<void>
  submitText: (rawText: string) => Promise<void>
  stop: () => void
  handleToolApprovalResponse: (response: ToolApprovalResponse) => Promise<void>
  renameConversation: (id: string, title: string) => Promise<void>
  deleteConversation: (id: string) => Promise<void>
}

export interface ChatSurfaceRouterBridge {
  route: Route
  navigate: (route: Route) => void
}

export interface ChatSurfaceSyncActions {
  updateRouterBridge: (bridge: ChatSurfaceRouterBridge) => void
  registerSurfaceMount: () => () => void
  syncRouteConversation: (conversationId: string | undefined) => void
}

export interface PendingAskState {
  query: string
  freshThreadReady: boolean
}

const uiMessageSchema = z
  .object({
    id: z.string(),
    role: z.enum(['system', 'user', 'assistant']),
    parts: z.array(z.record(z.string(), z.unknown())),
  })
  .passthrough()

/** Convert a persisted SQLite chat message row into an AI SDK UIMessage. */
export function toUiMessage(message: ChatMessage): UIMessage {
  const parsed = uiMessageSchema.safeParse(message.uiMessageJson)
  if (parsed.success) return parsed.data as unknown as UIMessage
  return {
    id: message.id,
    role: message.role,
    parts: [{ type: 'text', text: message.contentText, state: 'done' }],
  }
}

/** Return true once the streaming assistant message contains visible text, reasoning, or tools. */
export function streamingMessageHasContent(message: UIMessage | undefined): boolean {
  if (!message || message.role !== 'assistant') return false
  return message.parts.some((p) => {
    const part = p as Record<string, unknown>
    const type = String(part['type'] ?? '')
    const text = String(part['text'] ?? '')
    return ((type === 'text' || type === 'reasoning') && text.length > 0) || type.startsWith('tool-')
  })
}

/** Read a pending Ask handoff query from `?q=` or sessionStorage. */
export function readPendingAskQuery(): string | null {
  if (typeof window === 'undefined') return null
  const urlQuery = new URLSearchParams(window.location.search).get('q')?.trim() || null
  if (urlQuery) return urlQuery
  try {
    return window.sessionStorage.getItem(ASK_QUERY_STORAGE_KEY)?.trim() || null
  } catch {
    return null
  }
}

/** Clear `?q=` from the URL and remove any stored Ask handoff query. */
export function clearPendingAskQuery(): void {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  if (params.has('q')) {
    params.delete('q')
    const nextSearch = params.toString()
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`,
    )
  }
  try {
    window.sessionStorage.removeItem(ASK_QUERY_STORAGE_KEY)
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

/** Map a persisted ChatModelSelection to a picker option value if still available. */
export function modelValueForSelection(
  options: readonly ChatModelOption[],
  selection: ChatModelSelection | null | undefined,
): string | null {
  if (!selection) return null
  return (
    options.find((o) => o.provider === selection.provider && o.model === selection.model)?.value ??
    null
  )
}

/** Return true when the conversation opened with the exact same text-only question. */
export function matchesOpeningTextOnlyQuestion(
  messages: readonly UIMessage[],
  query: string,
): boolean {
  const firstUser = messages.find((message) => message.role === 'user')
  if (!firstUser || firstUser.parts.some((part) => part.type === 'file')) return false
  const text = firstUser.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
  return text.trim() === query
}

export interface ChatSessionModelController {
  modelState: ChatModelState
  modelSelectionRef: { current: LanguageModelSelection | null }
  setSelectedModelValue: (value: string) => void
}

/** Own Chat's CLI provider readiness, model options, and persisted model selection. */
export function useChatSessionModel(): ChatSessionModelController {
  const [localSelectedModelValue, setLocalSelectedModelValue] = useState<string | null>(null)
  const modelSettings = useModelSettings()
  const cliDetection = useCliAiDetection()
  const chatSettings = useChatSettings()
  const setChatModelSelectionMutation = useSetChatModelSelection()

  const chatModelOptions = useMemo(
    () => buildChatModelOptions(cliDetection.data, modelSettings.data),
    [cliDetection.data, modelSettings.data],
  )
  const chatModelOptionsRef = useRef(chatModelOptions)
  chatModelOptionsRef.current = chatModelOptions

  const persistedModelValue = useMemo(
    () => modelValueForSelection(chatModelOptions, chatSettings.data?.modelSelection),
    [chatModelOptions, chatSettings.data?.modelSelection],
  )
  const effectiveModelValue = useMemo(() => {
    if (localSelectedModelValue && chatModelOptions.some((o) => o.value === localSelectedModelValue)) {
      return localSelectedModelValue
    }
    return (
      persistedModelValue ??
      defaultModelValue(modelSettings.data, cliDetection.data, chatModelOptions)
    )
  }, [
    chatModelOptions,
    cliDetection.data,
    localSelectedModelValue,
    modelSettings.data,
    persistedModelValue,
  ])
  const modelSelection = useMemo(
    () => modelSelectionForValue(chatModelOptions, effectiveModelValue),
    [chatModelOptions, effectiveModelValue],
  )
  const modelSelectionRef = useRef(modelSelection)
  modelSelectionRef.current = modelSelection

  const setChatModelSelectionRef = useRef(setChatModelSelectionMutation.mutate)
  setChatModelSelectionRef.current = setChatModelSelectionMutation.mutate

  const setSelectedModelValue = useCallback((value: string): void => {
    setLocalSelectedModelValue(value)
    const selection = modelSelectionForValue(chatModelOptionsRef.current, value)
    setChatModelSelectionRef.current(selection, {
      onError: () => {
        setLocalSelectedModelValue((current) => (current === value ? null : current))
      },
    })
  }, [])

  const hasAvailableCli = Boolean(
    cliDetection.data && (cliDetection.data.claude.available || cliDetection.data.codex.available),
  )
  const providerSetupState: ProviderSetupState =
    modelSettings.isPending || cliDetection.isPending
      ? 'loading'
      : modelSettings.isError || cliDetection.isError
        ? 'error'
        : hasAvailableCli
          ? 'ready'
          : 'missing'

  const modelState = useMemo<ChatModelState>(
    () => ({
      modelOptions: chatModelOptions,
      selectedModelValue: effectiveModelValue,
      modelSelection,
      providerSetupState,
      cliDetection: cliDetection.data,
    }),
    [chatModelOptions, cliDetection.data, effectiveModelValue, modelSelection, providerSetupState],
  )

  return { modelState, modelSelectionRef, setSelectedModelValue }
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
  resetThreadForNewChat: (options: { clearComposer: boolean }) => void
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
      clearPendingAskQuery()
      autoResumeHandledRef.current = true
      setPendingAsk({ query: nextQuery, freshThreadReady: false })
    }
    window.addEventListener(ASK_QUERY_EVENT, onAskQuery)
    return () => window.removeEventListener(ASK_QUERY_EVENT, onAskQuery)
  }, [autoResumeHandledRef, setPendingAsk, surfaceMountCount])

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
      routerBridgeRef.current?.navigate({ kind: 'chat', conversationId: latest.id })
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
      clearPendingAskQuery()
      setPendingAsk(null)
      return
    }
    if (providerSetupState !== 'ready' || waitingForHydration) return

    if (!pendingAsk.freshThreadReady) {
      if (matchesOpeningTextOnlyQuestion(messagesRef.current, pendingAsk.query)) {
        clearPendingAskQuery()
        setPendingAsk(null)
        const bridge = routerBridgeRef.current
        if (
          bridge &&
          activeConversationIdRef.current !== undefined &&
          bridge.route.kind === 'chat' &&
          bridge.route.conversationId !== activeConversationIdRef.current
        ) {
          bridge.navigate({ kind: 'chat', conversationId: activeConversationIdRef.current })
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
    clearPendingAskQuery()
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

export interface ChatToolApprovalController {
  executingApprovalCount: number
  executingApprovalCountRef: { current: number }
  handleToolApprovalResponse: (response: ToolApprovalResponse) => Promise<void>
}

/** Own Chat's write-tool approval execution count and persistence bridge. */
export function useChatToolApproval(params: {
  chatIdRef: { current: string }
  messagesRef: { current: UIMessage[] }
  queryClient: QueryClient
  setChatMessages: (messages: UIMessage[]) => void
  addToolApprovalResponseRef: { current: (response: ToolApprovalResponse) => void | PromiseLike<void> }
  expectedDatabasePathRef: { current: string | undefined }
}): ChatToolApprovalController {
  const {
    chatIdRef,
    messagesRef,
    queryClient,
    setChatMessages,
    addToolApprovalResponseRef,
    expectedDatabasePathRef,
  } = params
  const [executingApprovalCount, setExecutingApprovalCount] = useState(0)
  const executingApprovalCountRef = useRef(0)

  const handleToolApprovalResponse = useCallback(
    async (response: ToolApprovalResponse): Promise<void> => {
      if (response.approved) {
        executingApprovalCountRef.current += 1
        setExecutingApprovalCount(executingApprovalCountRef.current)
      }
      try {
        await handleChatToolApprovalResponse(response, {
          chatId: chatIdRef.current,
          getMessages: () => messagesRef.current,
          queryClient,
          setMessages: setChatMessages,
          addToolApprovalResponse: addToolApprovalResponseRef.current,
          ...(expectedDatabasePathRef.current
            ? { expectedDatabasePath: expectedDatabasePathRef.current }
            : {}),
        })
      } catch {
        // Keep stale approvals visible and retryable without unhandled rejections.
      } finally {
        if (response.approved) {
          executingApprovalCountRef.current = Math.max(0, executingApprovalCountRef.current - 1)
          setExecutingApprovalCount(executingApprovalCountRef.current)
        }
      }
    },
    [addToolApprovalResponseRef, chatIdRef, expectedDatabasePathRef, messagesRef, queryClient, setChatMessages],
  )

  return { executingApprovalCount, executingApprovalCountRef, handleToolApprovalResponse }
}
