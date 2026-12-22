import { memo, useCallback, useMemo, type ReactNode } from 'react'
import type { UIMessage } from 'ai'
import { asToolPart, uiMessageError } from '../../lib/ai/ui-message-utils'
import { useRouter } from '../../routing/router'
import { Alert } from '../alert'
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
import { ChatToolChip, type ToolApprovalResponse } from './chat-tool-chip'
import { inspectorTargetForChatSource } from './chat-tool-sources'
import { isWriteToolName } from './chat-write-tool-chip'
import { toolNameFromPart } from './chat-tool-state'
import { ChatUserAttachments } from './chat-user-attachments'

/** Scrollable conversation with validated sources and approval-gated tool requests. */
export function ChatMessageList({
  messages,
  streamingMessageId,
  showThinking,
  createdAt,
  onToolApprovalResponse,
}: {
  messages: UIMessage[]
  streamingMessageId: string | null
  showThinking: boolean
  createdAt: string | undefined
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

  const started = createdAt ? new Date(createdAt) : null
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end" scrollMargin={16}>
      <MessageScroller className="min-h-0 flex-1">
        <MessageScrollerViewport aria-label="Chat messages" className="px-1">
          <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-4 py-3 sm:px-4">
            {started && Number.isFinite(started.getTime()) ? (
              <time dateTime={createdAt} className="text-center text-xs font-medium text-muted-foreground">
                {started.toDateString() === new Date().toDateString() ? 'Today' : started.toLocaleDateString()}
                {`, ${started.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
              </time>
            ) : null}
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
            <Bubble variant="default">
              <BubbleContent className="lb-question select-text rounded-2xl rounded-br-md px-3.5 py-2 text-base leading-normal">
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

  // Keep pending actions and approvals in place. Settled read results follow the answer.
  const turnError = uiMessageError(message)
  const hasAnswer = !isStreaming && replyMarkdown !== null
  return (
    <Message>
      <MessageContent className="group/assistant-response relative pr-9">
        <Bubble variant="ghost" className="w-full">
          <BubbleContent className="flex w-full max-w-full flex-col gap-2 text-base">
            {message.parts.map((part, index) => {
              if (part.type === 'text') {
                return part.text ? (
                  <ChatMarkdown
                    key={`${message.id}-${index}`}
                    text={part.text}
                    isStreaming={isStreaming}
                    sources={sources}
                    onOpenSource={onOpenSource}
                  />
                ) : null
              }

              if (part.type === 'reasoning') {
                return (
                  <Marker key={`${message.id}-${index}`} className="text-xs">
                    <MarkerContent>{part.text}</MarkerContent>
                  </Marker>
                )
              }

              const toolPart = asToolPart(part)
              if (toolPart) {
                return (
                  <Marker
                    key={`${message.id}-${index}`}
                    className={hasAnswer && toolPart.state === 'output-available' && !isWriteToolName(toolNameFromPart(toolPart)) ? 'lb-read-result order-last' : ''}
                  >
                    <MarkerContent className="w-full">
                      <ChatToolChip
                        part={toolPart}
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
            {turnError ? <Alert variant="error">{turnError}</Alert> : null}
          </BubbleContent>
        </Bubble>
        {replyMarkdown !== null ? (
          <MessageFooter className="pointer-events-none absolute top-0 right-0 px-0 opacity-0 transition-opacity duration-100 group-hover/assistant-response:pointer-events-auto group-hover/assistant-response:opacity-100 group-focus-within/assistant-response:pointer-events-auto group-focus-within/assistant-response:opacity-100">
            <ChatCopyButton text={replyMarkdown} />
          </MessageFooter>
        ) : null}
      </MessageContent>
    </Message>
  )
})
