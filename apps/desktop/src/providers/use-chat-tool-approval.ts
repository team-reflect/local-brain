import { useCallback, useRef, useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { UIMessage } from 'ai'
import { handleChatToolApprovalResponse } from '../lib/ai/chat-approval'
import type { ToolApprovalResponse } from '../lib/ai/ui-message-utils'

export interface ChatToolApprovalController {
  executingApprovalCount: number
  executingApprovalCountRef: { current: number }
  handleToolApprovalResponse: (response: ToolApprovalResponse) => Promise<void>
}

/** Own Chat's write-tool approval execution count and persistence bridge. */
export function useChatToolApproval(params: {
  chatIdRef: { current: string }
  messagesRef: { current: UIMessage[] }
  /** True while a turn is submitted or streaming. */
  turnPendingRef: { current: boolean }
  queryClient: QueryClient
  setChatMessages: (messages: UIMessage[]) => void
  addToolApprovalResponseRef: { current: (response: ToolApprovalResponse) => void | PromiseLike<void> }
  expectedDatabasePathRef: { current: string | undefined }
}): ChatToolApprovalController {
  const {
    chatIdRef,
    messagesRef,
    turnPendingRef,
    queryClient,
    setChatMessages,
    addToolApprovalResponseRef,
    expectedDatabasePathRef,
  } = params
  const [executingApprovalCount, setExecutingApprovalCount] = useState(0)
  const executingApprovalCountRef = useRef(0)

  const handleToolApprovalResponse = useCallback(
    async (response: ToolApprovalResponse): Promise<void> => {
      // The next stream write would restore the undecided card over this decision.
      if (turnPendingRef.current) return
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
    [addToolApprovalResponseRef, chatIdRef, expectedDatabasePathRef, messagesRef, queryClient, setChatMessages, turnPendingRef],
  )

  return { executingApprovalCount, executingApprovalCountRef, handleToolApprovalResponse }
}
