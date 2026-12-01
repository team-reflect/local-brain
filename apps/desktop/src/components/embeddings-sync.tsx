import { useEffect, useReducer, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  createEmbeddingsSyncController,
  type EmbeddingsSyncController,
} from '../lib/embeddings-sync-controller'
import { useEmbeddingsStatus } from '../lib/queries'

/**
 * Headless coordinator for semantic search (Reflect-embeddings port). Mounted
 * once at the app root; renders nothing. Delegates lifecycle, mutation
 * subscription, and throttled backfill execution to {@link EmbeddingsSyncController}.
 */
export function EmbeddingsSync(): null {
  const status = useEmbeddingsStatus()
  const queryClient = useQueryClient()
  const controllerRef = useRef<EmbeddingsSyncController | null>(null)
  const [automaticRetryVersion, retryAutomaticBackfill] = useReducer(
    (version: number) => version + 1,
    0,
  )

  useEffect(() => {
    const controller = createEmbeddingsSyncController(queryClient, retryAutomaticBackfill)
    controllerRef.current = controller
    return () => {
      controller.dispose()
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
    }
  }, [queryClient])

  useEffect(() => {
    controllerRef.current?.sync(status.data)
  }, [automaticRetryVersion, status.data])

  return null
}
