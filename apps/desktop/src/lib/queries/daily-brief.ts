import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { briefSourceTitles, latestDailyBriefNote, localDateString, type BriefReference } from '@local-brain/core'
import { generateTodayDailyBrief } from '../ai/daily-brief'
import { queryKeys } from './keys'

export function useDailyBriefNote(date = localDateString()) {
  return useQuery({
    queryKey: queryKeys.dailyBriefNote(date),
    queryFn: () => latestDailyBriefNote(date).then((note) => note ?? null),
  })
}

export function useGenerateDailyBrief(date = localDateString()) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: generateTodayDailyBrief,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.dailyBriefNote(date) })
    },
  })
}

/** Batch titles from the cited records only, without loading full inspector data. */
export function useBriefSourceTitles(sources: readonly BriefReference[]) {
  const refs = sources.filter((ref) => ref.kind !== 'task')
  return useQuery({
    queryKey: queryKeys.briefSources(refs),
    queryFn: () => briefSourceTitles(refs),
    enabled: refs.length > 0,
  })
}
