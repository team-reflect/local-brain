import type { DragEvent, FormEvent, ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
import type { CliAiDetection } from '@local-brain/core'
import { Alert } from '../components/alert'
import { Button } from '../components/button'
import { Loading } from '../components/loading'
import { ChatComposer } from '../components/chat/chat-composer'
import { ChatMessageList } from '../components/chat/chat-message-list'
import { ThreadSwitcher } from '../components/chat/thread-switcher'
import { imageFilesFrom } from '../lib/ai/chat-attachments'
import {
  useChatActions,
  useChatAttachments,
  useChatDraft,
  useChatModel,
  useChatState,
  useSyncChatSurface,
} from '../providers/chat-session'
import { useRouter } from '../routing/router'

function hasFileTransferTypes(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer?.types) return false
  return Array.from(dataTransfer.types).includes('Files')
}

export function ChatSurface({ conversationId }: { conversationId: string | undefined }): ReactNode {
  const { route, navigate } = useRouter()
  useSyncChatSurface(conversationId, { route, navigate })

  const { cliDetection, providerSetupState } = useChatModel()
  const {
    activeConversationId,
    chatId,
    composerPending,
    conversations,
    deletingConversation,
    displayedMessages,
    error,
    historyUnavailable,
    renamingConversation,
    showThinking,
    streamingMessageId,
    waitingForHydration,
  } = useChatState()
  const {
    attachImages,
    deleteConversation,
    handleToolApprovalResponse,
    openConversation,
    renameConversation,
    startNewChat,
    submitText,
  } = useChatActions()

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (hasFileTransferTypes(event.dataTransfer)) {
      event.preventDefault()
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    if ((event.dataTransfer?.files?.length ?? 0) === 0) {
      return
    }
    // Claim every file drop, matching or not: the webview's default for an
    // unhandled file is to navigate to it, replacing the app.
    event.preventDefault()
    if (providerSetupState !== 'ready') return
    const files = imageFilesFrom(event.dataTransfer)
    if (files.length > 0) {
      void attachImages(files)
    }
  }

  const hasSavedHistory = Boolean(
    activeConversationId && (displayedMessages.length > 0 || waitingForHydration),
  )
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
    chatContent = <ConfigureProviderPrompt detection={cliDetection} onConfigure={openAiSettings} />
  } else {
    chatContent = (
      <>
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
            disabled={composerPending || providerSetupState !== 'ready'}
            onSelectStarter={(prompt) => void submitText(prompt)}
            onToolApprovalResponse={handleToolApprovalResponse}
          />
        )}
        {error ? (
          <Alert variant="error" className="mx-auto mb-3 w-full max-w-3xl">
            {error.message}
          </Alert>
        ) : null}
        {providerSetupState === 'ready' ? (
          <ChatComposerBar />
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
    <div
      className="flex h-full min-h-0 flex-col"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <ThreadSwitcher
        activeId={activeConversationId}
        conversations={conversations}
        deleting={deletingConversation}
        renaming={renamingConversation}
        onNew={startNewChat}
        onOpen={openConversation}
        onRename={renameConversation}
        onDelete={deleteConversation}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {chatContent}
      </div>
    </div>
  )
}

function ChatComposerBar(): ReactNode {
  const draft = useChatDraft()
  const attachments = useChatAttachments()
  const { modelOptions, selectedModelValue } = useChatModel()
  const { composerPending, pending } = useChatState()
  const {
    attachImages,
    removeAttachment,
    setDraft,
    setSelectedModelValue,
    stop,
    submitComposer,
  } = useChatActions()

  function onSubmit(event: FormEvent): void {
    event.preventDefault()
    void submitComposer()
  }

  return (
    <ChatComposer
      draft={draft}
      modelOptions={modelOptions}
      pending={composerPending}
      streaming={pending}
      onStop={stop}
      selectedModelValue={selectedModelValue}
      setDraft={setDraft}
      setSelectedModelValue={setSelectedModelValue}
      attachments={attachments}
      onAttachImages={attachImages}
      onRemoveAttachment={removeAttachment}
      onSubmit={onSubmit}
    />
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
