import { useQuery } from '@tanstack/react-query'
import {
  archiveMemory,
  listCitationsForSubject,
  listEvidenceFromDocument,
  listMemoriesForRecord,
  removeEvidenceRef,
  unlinkAffiliation,
  unlinkMemoryFromRecord,
  unlinkRecords,
  type LinkedRecord,
  type LinkRef,
} from '@local-brain/core'
import { errorMessage } from '../utils'
import { queryKeys } from './keys'
import { useBrainRecordMutation } from './use-brain-record-mutation'

/**
 * Memories, citations, and the Plan 05b correction mutations (unlink a record,
 * archive/unlink a memory, remove a wrong citation). Corrections touch
 * links/memories that fan out across many detail pages, the graph, and Today,
 * so they invalidate brain-record queries without touching app/CLI/picker queries.
 */

export function useMemoriesForRecord(recordType: string, recordId: string) {
  return useQuery({
    queryKey: queryKeys.memories(recordType, recordId),
    queryFn: () => listMemoriesForRecord(recordType, recordId),
  })
}

export function useCitationsForSubject(subjectType: string, subjectId: string) {
  return useQuery({
    queryKey: queryKeys.citations(subjectType, subjectId),
    queryFn: () => listCitationsForSubject(subjectType, subjectId),
  })
}

export function useEvidenceFromDocument(documentId: string) {
  return useQuery({
    queryKey: queryKeys.documentEvidence(documentId),
    queryFn: () => listEvidenceFromDocument(documentId),
  })
}

/** Sever a link. `affiliationId` limits a person's organization unlink to that one role. */
export function useUnlinkRecord() {
  return useBrainRecordMutation(
    ({ a, b, affiliationId }: { a: LinkRef; b: LinkRef; affiliationId?: string }) =>
      a.kind === 'person' && affiliationId !== undefined
        ? unlinkAffiliation(a.id, affiliationId)
        : unlinkRecords(a, b),
  )
}

/**
 * A ready-made unlink handler for a detail page: returns a callback that severs
 * the link between the page's record (`source`) and a linked record. Memory
 * links are corrected separately, so memory targets are ignored here. The
 * callback never rejects; it resolves to an error message when the write fails.
 */
export function useUnlinkFrom(
  source: LinkRef,
): (record: LinkedRecord) => Promise<string | null> {
  const unlink = useUnlinkRecord()
  return async (record) => {
    if (record.kind === 'memory') return null
    try {
      await unlink.mutateAsync({
        a: source,
        b: { kind: record.kind, id: record.id },
        ...(record.affiliationId !== undefined ? { affiliationId: record.affiliationId } : {}),
      })
      return null
    } catch (error) {
      return errorMessage(error)
    }
  }
}

export function useArchiveMemory() {
  return useBrainRecordMutation((id: string) => archiveMemory(id))
}

export function useUnlinkMemory() {
  return useBrainRecordMutation(
    (vars: { memoryId: string; recordType: string; recordId: string }) =>
      unlinkMemoryFromRecord(vars.memoryId, vars.recordType, vars.recordId),
  )
}

export function useRemoveEvidenceRef() {
  return useBrainRecordMutation((id: string) => removeEvidenceRef(id))
}
