import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { acceptSuggestion, dismissSuggestion, listOpenSuggestions } from '@local-brain/core'
import { queryKeys } from './keys'
import { useBrainRecordMutation } from './use-brain-record-mutation'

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
  return useBrainRecordMutation((id: string) => acceptSuggestion(id))
}

export function useDismissSuggestion() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => dismissSuggestion(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.suggestions() }),
    meta: { affectsChunks: false },
  })
}
