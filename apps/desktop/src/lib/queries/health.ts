import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { getBrainHealth, type BrainHealth } from '@local-brain/core'
import { queryKeys } from './keys'

/** Query key for the active brain's freshness and hygiene snapshot. */
export const BRAIN_HEALTH_KEY = queryKeys.brainHealth()

/** Read source freshness, embedding coverage, stale-task count, and daily-brief recency. */
export function useBrainHealth(): UseQueryResult<BrainHealth> {
  return useQuery<BrainHealth>({
    queryKey: BRAIN_HEALTH_KEY,
    queryFn: () => getBrainHealth(),
  })
}
