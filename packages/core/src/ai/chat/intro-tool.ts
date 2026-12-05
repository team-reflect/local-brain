import { tool } from 'ai'
import { z } from 'zod'
import { assertActiveDatabaseIdentity, type DatabaseIdentity } from '../../db/identity'
import { findIntroPaths } from '../../domains/relationships/intros'

const DEFAULT_INTRO_PATHS_LIMIT = 8
const MAX_INTRO_PATHS_LIMIT = 15

export function createFindIntroPathsTool(identity: DatabaseIdentity | undefined) {
  return tool({
    description:
      'Find ranked direct connections and warm-introduction paths (1–3 hops) from the user to a target person or organization across explicit relationships, shared interactions, shared organizations, and shared projects. ' +
      'Resolve the exact targetId with search_records first when needed.',
    inputSchema: z.object({
      targetKind: z
        .enum(['person', 'organization'])
        .describe('Whether the target is a person or an organization.'),
      targetId: z
        .string()
        .trim()
        .min(1)
        .describe('Exact Local Brain record id of the target person or organization.'),
      maxHops: z
        .number()
        .int()
        .min(1)
        .max(3)
        .optional()
        .describe('Max hops from the user: 1 direct, 2 warm intro (default), 3 extended.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_INTRO_PATHS_LIMIT)
        .optional()
        .describe(`Max ranked intro paths to return (default ${DEFAULT_INTRO_PATHS_LIMIT}).`),
    }),
    execute: async ({ targetKind, targetId, maxHops, limit }) => {
      if (identity) await assertActiveDatabaseIdentity(identity)
      const result = await findIntroPaths(
        { kind: targetKind, id: targetId },
        {
          ...(maxHops !== undefined ? { maxHops: maxHops as 1 | 2 | 3 } : {}),
          limit: limit ?? DEFAULT_INTRO_PATHS_LIMIT,
        },
      )
      if (identity) await assertActiveDatabaseIdentity(identity)
      return {
        selfId: result.selfId,
        target: {
          recordType: result.target.kind,
          recordId: result.target.id,
          recordRef: `${result.target.kind}:${result.target.id}`,
          name: result.target.name,
          found: result.target.found,
        },
        count: result.paths.length,
        paths: result.paths.map((path) => ({
          hopCount: path.hopCount,
          isDirect: path.isDirect,
          overallScore: path.overallScore,
          strength: path.strength,
          summary: path.summary,
          targetPerson: {
            recordType: 'person' as const,
            recordId: path.targetPerson.id,
            recordRef: `person:${path.targetPerson.id}`,
            name: path.targetPerson.name,
            headline: path.targetPerson.headline,
          },
          ...(path.targetAffiliation
            ? {
                targetAffiliation: {
                  organizationId: path.targetAffiliation.organizationId,
                  organizationName: path.targetAffiliation.organizationName,
                  title: path.targetAffiliation.title,
                  role: path.targetAffiliation.role,
                  isCurrent: path.targetAffiliation.isCurrent,
                },
              }
            : {}),
          connectors: path.connectors.map((connector) => ({
            recordType: 'person' as const,
            recordId: connector.id,
            recordRef: `person:${connector.id}`,
            name: connector.name,
            headline: connector.headline,
          })),
          hops: path.hops.map((hop) => ({
            fromPersonId: hop.fromPersonId,
            fromName: hop.fromName,
            toPersonId: hop.toPersonId,
            toName: hop.toName,
            score: hop.score,
            strength: hop.strength,
            summary: hop.summary,
            explicitKinds: hop.explicitKinds,
            sharedInteractionCount: hop.sharedInteractionCount,
            smallGroupInteractionCount: hop.smallGroupInteractionCount,
            ...(hop.latestInteractionId
              ? {
                  latestInteractionId: hop.latestInteractionId,
                  latestInteractionRef: `interaction:${hop.latestInteractionId}`,
                  latestInteractionTitle: hop.latestInteractionTitle,
                }
              : {}),
            sharedOrganizations: hop.sharedOrganizations,
            sharedProjects: hop.sharedProjects,
          })),
        })),
      }
    },
  })
}
