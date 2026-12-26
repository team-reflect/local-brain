import type { UIMessage } from 'ai'
import type { ChatConversation, CliAiDetection } from '@local-brain/core'
import type { ChatModelOption } from '../lib/ai/chat-model-options'
import type { LanguageModelSelection } from '../lib/ai/provider'
import type { ToolApprovalResponse } from '../lib/ai/ui-message-utils'
import type { Route } from '../routing/route'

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
  /** One sentence per file the composer refused, until the queue next changes. */
  attachmentProblems: readonly string[]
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
  /** Open a route the user asked for, as a new history entry. */
  navigate: (route: Route) => void
  /** Correct the current entry in place, so Back never lands on an address that redirects. */
  replace: (route: Route) => void
}

export interface ChatSurfaceSyncActions {
  updateRouterBridge: (bridge: ChatSurfaceRouterBridge) => void
  registerSurfaceMount: () => () => void
  syncRouteConversation: (conversationId: string | undefined, initialQuery?: string | undefined) => void
}

export interface ThreadResetOptions {
  clearComposer: boolean
  /** Reuse the current history entry because the thread it names is gone. */
  replaceRoute?: boolean
}

export interface PendingAskState {
  query: string
  freshThreadReady: boolean
}
