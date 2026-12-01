import { useCallback, useRef, useState, type RefObject } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { lastAssistantMessageIsCompleteWithApprovalResponses, type UIMessage } from 'ai'
import { handleChatToolApprovalResponse } from '../../lib/ai/chat-approval'
import type { ToolApprovalResponse } from '../../lib/ai/ui-message-utils'

export interface ChatApprovalBridge {
  getMessages: () => readonly UIMessage[]
  setMessages: (messages: UIMessage[]) => void
  addToolApprovalResponse: (response: ToolApprovalResponse) => void | PromiseLike<void>
}

export interface ChatApprovalQueueState {
  executingApprovalCount: number
  sendAutomaticallyWhen: typeof lastAssistantMessageIsCompleteWithApprovalResponses
  handleToolApprovalResponse: (response: ToolApprovalResponse) => Promise<void>
}

/**
 * Coordinate in-flight write-tool approval executions so automatic turn
 * continuation waits until every approved local mutation finishes persisting.
 */
export function useChatApprovalQueue({
  chatId,
  bridgeRef,
  queryClient,
  expectedDatabasePath,
}: {
  chatId: string
  bridgeRef: RefObject<ChatApprovalBridge | null>
  queryClient: QueryClient
  expectedDatabasePath: string | undefined
}): ChatApprovalQueueState {
  const [executingApprovalCount, setExecutingApprovalCount] = useState(0)
  const executingApprovalCountRef = useRef(0)

  const sendAutomaticallyWhen = useCallback<
    typeof lastAssistantMessageIsCompleteWithApprovalResponses
  >(
    (options) =>
      executingApprovalCountRef.current === 0 &&
      lastAssistantMessageIsCompleteWithApprovalResponses(options),
    [],
  )

  const incrementCount = useCallback((): void => {
    const nextCount = executingApprovalCountRef.current + 1
    executingApprovalCountRef.current = nextCount
    setExecutingApprovalCount(nextCount)
  }, [])

  const decrementCount = useCallback((): void => {
    const nextCount = Math.max(0, executingApprovalCountRef.current - 1)
    executingApprovalCountRef.current = nextCount
    setExecutingApprovalCount(nextCount)
  }, [])

  const handleToolApprovalResponse = useCallback(
    async (response: ToolApprovalResponse): Promise<void> => {
      const bridge = bridgeRef.current
      if (!bridge) return
      if (response.approved) incrementCount()
      try {
        await handleChatToolApprovalResponse(response, {
          chatId,
          getMessages: bridge.getMessages,
          queryClient,
          setMessages: bridge.setMessages,
          addToolApprovalResponse: bridge.addToolApprovalResponse,
          ...(expectedDatabasePath ? { expectedDatabasePath } : {}),
        })
      } catch {
        // The handler keeps stale approvals visible and retryable. Any remaining
        // storage failure must not escape the event callback as an unhandled promise.
      } finally {
        if (response.approved) decrementCount()
      }
    },
    [
      bridgeRef,
      chatId,
      decrementCount,
      expectedDatabasePath,
      incrementCount,
      queryClient,
    ],
  )

  return {
    executingApprovalCount,
    sendAutomaticallyWhen,
    handleToolApprovalResponse,
  }
}
