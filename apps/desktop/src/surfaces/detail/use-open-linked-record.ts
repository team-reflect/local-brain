import { useCallback } from 'react'
import type { LinkedRecord } from '@local-brain/core'
import { openLinkedRecord, useInspector } from '../../components/inspector-sheet'
import { useRouter } from '../../routing/router'

/** Open a linked record in the inspector, or on its own page when it has no inspector view. */
export function useOpenLinkedRecord(): (record: LinkedRecord) => void {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  return useCallback(
    (record) => openLinkedRecord(record, openInspector, navigate),
    [navigate, openInspector],
  )
}
