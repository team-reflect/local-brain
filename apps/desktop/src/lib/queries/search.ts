import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { paletteSearch, type SearchHit, type SearchOptions } from '@local-brain/core'
import { queryKeys } from './keys'

/** Search hooks for the command palette. */

export const PALETTE_SEARCH_QUERY_KEY = queryKeys.paletteSearch()

/** Record kinds one palette search is limited to. */
export type PaletteSearchScope = Pick<SearchOptions, 'kinds' | 'interactionKinds'>

/** Command-palette search across record types, semantically supplemented when available. */
export function usePaletteSearch(
  query: string,
  scope: PaletteSearchScope | null = null,
): UseQueryResult<SearchHit[]> {
  const trimmed = query.trim()
  return useQuery({
    queryKey: [...queryKeys.paletteSearch(trimmed), ...(scope ? [scope] : [])],
    queryFn: () => paletteSearch(trimmed, scope ?? {}),
    enabled: trimmed.length > 0,
  })
}
