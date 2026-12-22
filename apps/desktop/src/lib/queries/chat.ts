import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import {
  archiveConversation,
  getConversation,
  listConversations,
  listMessages,
  updateConversationTitle,
} from '@local-brain/core'
import { invalidateBrainRecordQueries, queryKeys } from './keys'

export function invalidateChatTurnQueries(queryClient: QueryClient, chatId: string): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.chatConversations() })
  void queryClient.invalidateQueries({ queryKey: queryKeys.chatMessages(chatId) })
  void invalidateBrainRecordQueries(queryClient)
}

export function useConversations() {
  return useQuery({
    queryKey: queryKeys.chatConversations(),
    queryFn: () => listConversations(),
  })
}

/** Read one conversation, archived or not. Keyed under the list so both invalidate together. */
export function useConversation(id: string | undefined) {
  return useQuery({
    queryKey: [...queryKeys.chatConversations(), id ?? null],
    queryFn: async () => (id ? ((await getConversation(id)) ?? null) : null),
    enabled: id !== undefined,
  })
}

export function useRenameConversation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      updateConversationTitle(id, title),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.chatConversations() })
    },
    meta: { affectsChunks: false },
  })
}

export function useDeleteConversation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => archiveConversation(id),
    onSuccess: (_count, id) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.chatConversations() })
      void queryClient.invalidateQueries({ queryKey: queryKeys.chatMessages(id) })
    },
    meta: { affectsChunks: false },
  })
}

export function useMessages(conversationId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.chatMessages(conversationId ?? null),
    queryFn: () => (conversationId ? listMessages(conversationId) : Promise.resolve([])),
    enabled: conversationId !== undefined,
  })
}
