import { useEffect } from 'react'
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { importProgress, setupEnvironment, syncRunReport } from '@local-brain/core'
import type { SetupDraft } from '../setup-draft'
import { useActiveBrain } from './brains'
import { invalidateBrainRecordQueries, queryKeys } from './keys'

/** Local app availability and default destination for the chooser. */
export function useSetupEnvironment() {
  return useQuery({
    queryKey: queryKeys.setupEnvironment(),
    queryFn: setupEnvironment,
    retry: false,
  })
}

/** Poll only after a handoff, and only while the first import is pending. */
export function useImportProgress(root: string, draft: SetupDraft) {
  const { sources, copiedAt, fileFolder } = draft
  const brain = useActiveBrain().data
  const databasePath = brain?.rootPath === root ? brain.databasePath : null
  const client = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.importProgress(root, sources, copiedAt, fileFolder),
    queryFn:
      databasePath && copiedAt && sources.length && !draft.existing
        ? () => importProgress(databasePath, sources, copiedAt, fileFolder)
        : skipToken,
    refetchInterval: (q) => {
      if (!copiedAt || q.state.data?.every((row) => row.count > 0)) return false
      return Date.now() - Date.parse(copiedAt) < 30 * 60_000 ? 8000 : 60_000
    },
  })
  useEffect(() => {
    if (query.data?.some((row) => row.count > 0)) void invalidateBrainRecordQueries(client)
  }, [client, query.data])
  return query
}

/** Read the active brain's optional status file without probing any scheduler. */
export function useSyncRunReport(root: string) {
  return useQuery({
    queryKey: queryKeys.syncReport(root),
    queryFn: () => syncRunReport(root),
    enabled: Boolean(root),
    retry: false,
    // Re-render at the due time even if the same report is still on disk.
    notifyOnChangeProps: ['data', 'dataUpdatedAt', 'isError', 'isPending'],
    refetchInterval: 60_000,
  })
}
