import { memo, useCallback, useMemo, type ReactNode } from 'react'
import type { UIMessage } from 'ai'
import { Sparkles } from 'lucide-react'
import { useRouter } from '../../routing/router'
import { useInspector } from '../inspector-sheet'
import { Bubble, BubbleContent } from '../ui/bubble'
import { Marker, MarkerContent } from '../ui/marker'
import { Message, MessageContent, MessageFooter } from '../ui/message'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '../ui/message-scroller'
import { assistantReplyMarkdown } from './chat-copy'
import { ChatCopyButton } from './chat-copy-button'
import { ChatMarkdown } from './chat-markdown'
import {
  chatSourcesFromMessageParts,
  routeForChatSource,
  type ChatSource,
} from './chat-sources'
import { ChatToolChip, type ToolApprovalResponse, type ToolPart } from './chat-tool-chip'
import { inspectorTargetForChatSource } from './chat-tool-sources'
import { ChatUserAttachments } from './chat-user-attachments'

/** Curated starter prompts displayed on a fresh Ask thread. */
export const ASK_STARTER_PROMPTS: readonly string[] = [
  "What's on my calendar this week?",
  'Summarize open House items',
  'What am I waiting on?',
  'Who have I been in touch with recently?',
]

export function ChatMessageList({
  messages,
  streamingMessageId,
  showThinking,
  disabled = false,
  onSelectStarter,
  onToolApprovalResponse,
}: {
  messages: UIMessage[]
  streamingMessageId: string | null
  showThinking: boolean
  disabled?: boolean
  onSelectStarter?: (prompt: string) => void
  onToolApprovalResponse: (response: ToolApprovalResponse) => void | PromiseLike<void>
}): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const onOpenSource = useCallback(
    (source: ChatSource): void => {
      const target = inspectorTargetForChatSource(source)
      if (target) {
        openInspector(target)
        return
      }
      const route = routeForChatSource(source)
      if (route) navigate(route)
    },
    [navigate, openInspector],
  )

  if (messages.length === 0 && !showThinking) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-4">
        <div className="mx-auto flex w-full max-w-2xl flex-col items-center text-center">
          <div className="mb-3 inline-flex size-10 items-center justify-center rounded-xl border border-border/80 bg-card text-primary shadow-2xs">
            <Sparkles aria-hidden className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">Ask your brain</h1>
          <p className="mt-1.5 max-w-md text-xs leading-5 text-muted-foreground">
            Grounded in your local emails, notes, calendar, tasks, and people. Any write action
            asks for your approval first.
          </p>
          <div className="mt-6 grid w-full max-w-xl grid-cols-1 gap-2 sm:grid-cols-2">
            {ASK_STARTER_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                disabled={disabled}
                onClick={() => onSelectStarter?.(prompt)}
                className="lb-card-elevated flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                <span className="line-clamp-2">{prompt}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    )
  }

  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end" scrollMargin={16}>
      <MessageScroller className="min-h-0 flex-1">
        <MessageScrollerViewport aria-label="Chat messages" className="px-2 sm:px-4">
          <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-6 pt-6 pb-8">
            {messages.map((message) => (
              // The item's content-visibility paint containment clips at its
              // padding edge, cutting the copy button's focus ring where the
              // button sits flush with the message edge. Padding pushes that
              // clip edge outward and negative margin cancels it in layout.
              <MessageScrollerItem
                key={message.id}
                messageId={message.id}
                scrollAnchor={message.role === 'user'}
                className="-m-1 p-1"
              >
                <ChatMessageRow
                  message={message}
                  streamingMessageId={streamingMessageId}
                  onToolApprovalResponse={onToolApprovalResponse}
                  onOpenSource={onOpenSource}
                />
              </MessageScrollerItem>
            ))}
            {showThinking ? (
              <MessageScrollerItem messageId="thinking" className="-m-1 p-1">
                <Marker aria-label="Thinking">
                  <MarkerContent className="animate-pulse">Thinking…</MarkerContent>
                </Marker>
              </MessageScrollerItem>
            ) : null}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
  )
}

const ChatMessageRow = memo(function ChatMessageRow({
  message,
  streamingMessageId,
  onToolApprovalResponse,
  onOpenSource,
}: {
  message: UIMessage
  streamingMessageId: string | null
  onToolApprovalResponse: (response: ToolApprovalResponse) => void | PromiseLike<void>
  onOpenSource: (source: ChatSource) => void
}): ReactNode {
  const isStreaming = message.id === streamingMessageId
  const sources = useMemo(() => chatSourcesFromMessageParts(message.parts), [message.parts])
  const replyMarkdown = useMemo(
    () => (message.role === 'assistant' && !isStreaming ? assistantReplyMarkdown(message) : null),
    [isStreaming, message],
  )

  if (message.role === 'user') {
    const textParts = message.parts.filter(
      (part): part is Extract<UIMessage['parts'][number], { type: 'text' }> =>
        part.type === 'text' && part.text.trim().length > 0,
    )

    return (
      <Message align="end">
        <MessageContent className="items-end gap-2">
          <ChatUserAttachments parts={message.parts} />
          {textParts.length > 0 ? (
            <Bubble variant="muted">
              <BubbleContent className="select-text rounded-xl px-3.5 py-2.5 leading-6">
                {textParts.map((part, index) => (
                  <span key={`${message.id}-text-${index}`} className="whitespace-pre-wrap">
                    {part.text}
                  </span>
                ))}
              </BubbleContent>
            </Bubble>
          ) : null}
        </MessageContent>
      </Message>
    )
  }

  return (
    <Message>
      <MessageContent className="group/assistant-response">
        <Bubble variant="ghost" className="max-w-full">
          <BubbleContent className="flex w-full max-w-full flex-col gap-2">
            {message.parts.map((part, index) => {
              const partRecord = part as Record<string, unknown>
              const partType = String(partRecord['type'] ?? '')

              if (partType === 'text') {
                const text = String(partRecord['text'] ?? '')
                return text ? (
                  <ChatMarkdown
                    key={`${message.id}-${index}`}
                    text={text}
                    isStreaming={isStreaming}
                    sources={sources}
                    onOpenSource={onOpenSource}
                  />
                ) : null
              }

              if (partType === 'reasoning') {
                return (
                  <Marker key={`${message.id}-${index}`} className="text-xs">
                    <MarkerContent>{String(partRecord['text'] ?? '')}</MarkerContent>
                  </Marker>
                )
              }

              if (partType.startsWith('tool-')) {
                return (
                  <Marker key={`${message.id}-${index}`}>
                    <MarkerContent className="w-full">
                      <ChatToolChip
                        part={partRecord as unknown as ToolPart}
                        settled={!isStreaming}
                        onApprovalResponse={onToolApprovalResponse}
                        onOpenSource={onOpenSource}
                      />
                    </MarkerContent>
                  </Marker>
                )
              }

              return null
            })}
          </BubbleContent>
        </Bubble>
        {replyMarkdown !== null ? (
          <MessageFooter className="pointer-events-none -mt-1 opacity-0 transition-opacity duration-100 group-hover/assistant-response:pointer-events-auto group-hover/assistant-response:opacity-100 group-focus-within/assistant-response:pointer-events-auto group-focus-within/assistant-response:opacity-100">
            <ChatCopyButton text={replyMarkdown} />
          </MessageFooter>
        ) : null}
      </MessageContent>
    </Message>
  )
})
