import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import { invalidateBrainRecordQueries } from './keys'

/**
 * Mutation whose effects fan out across detail pages, search, the graph, and
 * Today: on success every brain-record query is invalidated, and the mutation
 * stays pending until those refetches settle. Carries no `affectsChunks` opt-out,
 * so semantic-index catch-up also runs.
 */
export function useBrainRecordMutation<TData, TVariables>(
  mutationFn: (variables: TVariables) => Promise<TData>,
): UseMutationResult<TData, Error, TVariables> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (variables: TVariables) => mutationFn(variables),
    onSuccess: () => invalidateBrainRecordQueries(queryClient),
  })
}
