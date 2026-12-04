import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  deletePersonRelationship,
  findIntroPaths,
  getPersonConnections,
  listPersonRelationships,
  upsertPersonRelationship,
  type IntroPathOptions,
  type IntroTarget,
  type NewPersonRelationship,
  type PersonConnectionsOptions,
} from '@local-brain/core'
import { queryKeys } from './keys'

/**
 * Query and mutation hooks for person-to-person relationships, inferred/mutual
 * pairwise connections, and warm-intro pathfinding.
 */

/** Explicit durable relationships involving `personId`, projected from their perspective. */
export function usePersonRelationships(personId: string) {
  return useQuery({
    queryKey: queryKeys.personRelationships(personId),
    queryFn: () => listPersonRelationships(personId),
  })
}

/** Ranked pairwise connections for `personId` (combining explicit and inferred ties). */
export function usePersonConnections(personId: string, options: PersonConnectionsOptions = {}) {
  return useQuery({
    queryKey: queryKeys.personConnections(personId, options),
    queryFn: () => getPersonConnections(personId, options),
  })
}

/**
 * Ranked warm-intro paths from `self` to a target person or organization.
 * Stays disabled when `target` is `null`.
 */
export function useIntroPaths(target: IntroTarget | null, options: IntroPathOptions = {}) {
  return useQuery({
    queryKey: queryKeys.introPaths(target, options),
    queryFn: () => {
      if (!target) {
        return Promise.resolve({
          selfId: null,
          target: { kind: 'person' as const, id: '', name: null, found: false },
          paths: [],
        })
      }
      return findIntroPaths(target, options)
    },
    enabled: target !== null,
  })
}

async function invalidateRelationshipViews(
  queryClient: ReturnType<typeof useQueryClient>,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.people() }),
    queryClient.invalidateQueries({ queryKey: ['person'] }),
    queryClient.invalidateQueries({ queryKey: queryKeys.graph() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.personRelationships() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.personConnections() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.introPaths() }),
  ])
}

/** Create or update an explicit person-to-person relationship and refresh dependent views. */
export function useUpsertPersonRelationship() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: NewPersonRelationship) => upsertPersonRelationship(input),
    onSuccess: () => invalidateRelationshipViews(queryClient),
  })
}

/** Delete an explicit person-to-person relationship by id and refresh dependent views. */
export function useDeletePersonRelationship() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => deletePersonRelationship(id),
    onSuccess: () => invalidateRelationshipViews(queryClient),
  })
}
