import type { DragEvent, FormEvent, ReactNode } from 'react'
import groveIcon from '../../../assets/app-icon-grove.svg'
import { ChatStarters } from '../../components/chat/chat-starters'
import { Alert } from '../../components/alert'
import { Button } from '../../components/button'
import { ChatComposer } from '../../components/chat/chat-composer'
import { ChatMessageList } from '../../components/chat/chat-message-list'
import { ThreadSwitcher } from '../../components/chat/thread-switcher'
import { Loading } from '../../components/loading'
import { imageFilesFrom } from '../../lib/ai/chat-attachments'
import {
  useChatActions,
  useChatAttachments,
  useChatDraft,
  useChatModel,
  useChatState,
  useSyncChatSurface,
} from '../../providers/chat-session'
import { useRouter } from '../../routing/router'
import { ConfigureProviderPrompt, ProviderSettingsError } from './provider-setup-gate'

function hasFileTransferTypes(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer?.types) return false
  return Array.from(dataTransfer.types).includes('Files')
}

export function ChatSurface({
  conversationId,
  initialQuery,
}: {
  conversationId: string | undefined
  initialQuery?: string | undefined
}): ReactNode {
  const { route, navigate, replace } = useRouter()
  const effectiveInitialQuery =
    initialQuery ?? (route.kind === 'chat' ? route.initialQuery : undefined)
  useSyncChatSurface(conversationId, { route, navigate, replace }, effectiveInitialQuery)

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

  const fresh = !waitingForHydration && !displayedMessages.length && !showThinking && providerSetupState === 'ready'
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
        ) : fresh ? (
          <div className="mb-4 flex flex-col items-center gap-2.5">
            <img src={groveIcon} className="size-12 rounded-[23%] shadow-md" alt="" />
            <h1 className="text-[22px] leading-tight font-semibold tracking-[-.036em]">Ask your brain</h1>
          </div>
        ) : (
          <ChatMessageList
            key={chatId}
            messages={displayedMessages}
            streamingMessageId={streamingMessageId}
            showThinking={showThinking}
            createdAt={conversations.find((item) => item.id === activeConversationId)?.createdAt}
            onToolApprovalResponse={handleToolApprovalResponse}
          />
        )}
        {error ? (
          <Alert variant="error" className="mx-auto mb-3 w-full max-w-3xl">
            {error.message}
          </Alert>
        ) : null}
        {providerSetupState === 'ready' ? (
          <ChatComposerBar followUp={!fresh} />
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
        {fresh ? <ChatStarters disabled={composerPending} onSelect={(prompt) => void submitText(prompt)} /> : null}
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
      <div className={fresh
        ? 'mx-auto flex min-h-0 w-full flex-1 flex-col overflow-y-auto px-1 py-2'
        : 'flex min-h-0 min-w-0 flex-1 flex-col'}>
        <div className={fresh ? 'm-auto w-full max-w-[590px] py-1' : 'contents'}>{chatContent}</div>
      </div>
    </div>
  )
}

function ChatComposerBar({ followUp }: { followUp: boolean }): ReactNode {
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
      followUp={followUp}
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
