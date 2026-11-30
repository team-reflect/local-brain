import type { DragEvent, FormEvent, ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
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

  const { providerClosed, providerSetupState } = useChatModel()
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
            onSelectStarter={(prompt) => void submitText(prompt)}
            onToolApprovalResponse={handleToolApprovalResponse}
          />
        )}
        {error ? (
          <Alert variant="error" className="mx-auto mb-3 w-full max-w-3xl">
            {error.message}
          </Alert>
        ) : null}
        <ChatComposerBar />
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
        <Alert variant="error">Could not load AI provider settings.</Alert>
        <Button className="mt-5" variant="outline" onClick={onConfigure}>
          Open AI providers
        </Button>
      </div>
    </div>
  )
}

function ConfigureProviderPrompt({ onConfigure }: { onConfigure: () => void }): ReactNode {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        <MessageSquare aria-hidden strokeWidth={1.5} className="size-8 text-muted-foreground" />
        <h2 className="mt-4 text-lg font-semibold text-foreground">Chat with your local brain</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Add an AI provider to start chatting. Local Brain calls the provider directly with
          your own key, stored in the OS keychain.
        </p>
        <Button className="mt-5" variant="primary" onClick={onConfigure}>
          Add an AI provider
        </Button>
      </div>
    </div>
  )
}
