import { useQuery } from '@tanstack/react-query'
import { getModelStatus } from '@local-brain/core'
import { queryKeys } from './keys'

/** The model-boundary status used by extraction and settings diagnostics. */
export function useModelStatus() {
  return useQuery({ queryKey: queryKeys.modelStatus(), queryFn: getModelStatus })
}
