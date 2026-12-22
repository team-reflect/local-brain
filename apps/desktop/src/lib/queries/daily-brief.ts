import { useCallback } from 'react'
import {
  hashKey,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import {
  briefSourceTitles,
  isAppError,
  latestDailyBriefNote,
  localDateString,
  type BriefReference,
} from '@local-brain/core'
import { generateTodayDailyBrief } from '../ai/daily-brief'
import { useActiveBrain } from './brains'
import { queryKeys } from './keys'

export function useDailyBriefNote(date = localDateString()) {
  return useQuery({
    queryKey: queryKeys.dailyBriefNote(date),
    queryFn: () => latestDailyBriefNote(date).then((note) => note ?? null),
  })
}

const BRIEF_GENERATION_KEY = 'daily-brief-generation'

/** Brains and dates already generated automatically, for the life of the app. */
const automaticGenerations = new WeakMap<QueryClient, Set<string>>()

/**
 * Generate the brief for one brain and date. Progress and errors come from the
 * mutation cache, so a surface that remounts mid-run still sees the run.
 */
export function useGenerateDailyBrief(date = localDateString()) {
  const queryClient = useQueryClient()
  const activeBrain = useActiveBrain()
  const mutationKey = [BRIEF_GENERATION_KEY, activeBrain.data?.rootPath ?? null, date]
  const runKey = hashKey(mutationKey)
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: async () => {
      try {
        return await generateTodayDailyBrief()
      } catch (error) {
        // Switching brains abandoned this run. It was not a real attempt, so let
        // Today start again when the user comes back to this brain.
        if (isAppError(error) && error.kind === 'stale') {
          automaticGenerations.get(queryClient)?.delete(runKey)
        }
        throw error
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.dailyBriefNote(date) })
    },
  })
  // Match the key here: useMutationState does not re-read when its filter changes.
  const latest = useMutationState({
    filters: { mutationKey: [BRIEF_GENERATION_KEY] },
    select: ({ options, state }) => ({
      runKey: hashKey(options.mutationKey ?? []),
      status: state.status,
      error: state.error,
    }),
  })
    .filter((run) => run.runKey === runKey)
    .at(-1)

  /** Start at most one automatic run per brain and date, even across remounts. */
  const generateAutomatically = useCallback((): void => {
    const generated = automaticGenerations.get(queryClient) ?? new Set<string>()
    automaticGenerations.set(queryClient, generated)
    if (generated.has(runKey)) return
    generated.add(runKey)
    mutate()
  }, [mutate, queryClient, runKey])

  return {
    generate: mutate,
    generateAutomatically,
    brainReady: !activeBrain.isPending,
    isPending: latest?.status === 'pending',
    error: latest?.error ?? null,
  }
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
