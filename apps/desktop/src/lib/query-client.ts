import { QueryClient } from '@tanstack/react-query'

/**
 * Shared TanStack Query client. Owns IPC/server-state caching and invalidation.
 * Every read and write goes to local SQLite over IPC, so `networkMode: 'always'`
 * stops TanStack from pausing them (and holding back edits) while offline.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      networkMode: 'always',
    },
    mutations: {
      networkMode: 'always',
    },
  },
})
