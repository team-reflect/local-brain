import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { acceptSuggestion, dismissSuggestion, listOpenSuggestions } from '@local-brain/core'
import { invalidateBrainRecordQueries, queryKeys } from './keys'

/**
 * The suggestions curation queue: open project/organization proposals the
 * importer recorded but did not auto-create. Accepting creates a project/org
 * and relinks cited records (tasks, interactions), so it invalidates brain-record
 * queries; dismissing only refreshes the suggestions queue.
 */

export function useOpenSuggestions() {
  return useQuery({
    queryKey: queryKeys.openSuggestions(),
    queryFn: listOpenSuggestions,
  })
}

export function useAcceptSuggestion() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => acceptSuggestion(id),
    onSuccess: () => invalidateBrainRecordQueries(queryClient),
  })
}

export function useDismissSuggestion() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => dismissSuggestion(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.suggestions() }),
    meta: { affectsChunks: false },
  })
}
