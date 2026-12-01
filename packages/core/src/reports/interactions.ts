import { db } from '../db/client'

export interface BriefSource {
  name: string | null
  slug: string | null
  externalKind: string | null
}

export interface BriefParticipant {
  id: string | null
  name: string
  role: string | null
  handle: string | null
}

export interface BriefInteraction {
  id: string
  title: string | null
  kind: string
  occurredAt: string | null
  summary: string | null
  excerpt: string | null
  source: BriefSource | null
  participants: BriefParticipant[]
}

interface RecentInteractionRow {
  id: string
  title: string | null
  kind: string
  occurredAt: string | null
  summary: string | null
  bodyText: string | null
}

const INTERACTION_EXCERPT_CHARS = 900
const INTERACTION_CHUNK_LIMIT = 2

function compactWhitespace(value: string | null | undefined): string | null {
  const compact = value?.replace(/\s+/g, ' ').trim()
  return compact ? compact : null
}

function clippedText(value: string | null | undefined, limit: number): string | null {
  const compact = compactWhitespace(value)
  if (!compact) return null
  if (compact.length <= limit) return compact
  return `${compact.slice(0, limit - 1).trimEnd()}…`
}

async function interactionChunkMap(interactionIds: readonly string[]): Promise<Map<string, string[]>> {
  const byInteraction = new Map<string, string[]>()
  if (interactionIds.length === 0) return byInteraction

  const rows = await db
    .selectFrom('contentChunks')
    .select(['recordId', 'text', 'chunkIndex'])
    .where('recordType', '=', 'interaction')
    .where('recordId', 'in', [...interactionIds])
    .where('chunkIndex', '<', INTERACTION_CHUNK_LIMIT)
    .orderBy('recordId', 'asc')
    .orderBy('chunkIndex', 'asc')
    .execute()

  for (const row of rows) {
    const list = byInteraction.get(row.recordId) ?? []
    list.push(row.text)
    byInteraction.set(row.recordId, list)
  }
  return byInteraction
}

async function interactionParticipantMap(
  interactionIds: readonly string[],
): Promise<Map<string, BriefParticipant[]>> {
  const byInteraction = new Map<string, BriefParticipant[]>()
  if (interactionIds.length === 0) return byInteraction

  const rows = await db
    .selectFrom('interactionParticipants')
    .leftJoin('people', 'people.id', 'interactionParticipants.personId')
    .select([
      'interactionParticipants.interactionId',
      'interactionParticipants.personId as id',
      'interactionParticipants.role',
      'interactionParticipants.handle',
      'interactionParticipants.displayName',
      'people.fullName as fullName',
    ])
    .where('interactionParticipants.interactionId', 'in', [...interactionIds])
    .orderBy('interactionParticipants.createdAt', 'asc')
    .execute()

  for (const row of rows) {
    const list = byInteraction.get(row.interactionId) ?? []
    list.push({
      id: row.id,
      name: row.fullName ?? row.displayName ?? row.handle ?? 'Unknown participant',
      role: row.role,
      handle: row.handle,
    })
    byInteraction.set(row.interactionId, list)
  }
  return byInteraction
}

async function interactionSourceMap(
  interactionIds: readonly string[],
): Promise<Map<string, BriefSource>> {
  const byInteraction = new Map<string, BriefSource>()
  if (interactionIds.length === 0) return byInteraction

  const identityRows = await db
    .selectFrom('externalIdentities')
    .leftJoin('sources', 'sources.id', 'externalIdentities.sourceId')
    .select([
      'externalIdentities.entityId',
      'externalIdentities.kind as externalKind',
      'sources.name as sourceName',
      'sources.slug as sourceSlug',
    ])
    .where('externalIdentities.entityType', '=', 'interaction')
    .where('externalIdentities.entityId', 'in', [...interactionIds])
    .orderBy('externalIdentities.createdAt', 'asc')
    .execute()

  for (const row of identityRows) {
    if (byInteraction.has(row.entityId)) continue
    if (!row.sourceName && !row.sourceSlug && !row.externalKind) continue
    byInteraction.set(row.entityId, {
      name: row.sourceName,
      slug: row.sourceSlug,
      externalKind: row.externalKind,
    })
  }

  const provenanceRows = await db
    .selectFrom('recordProvenance')
    .leftJoin('sources', 'sources.id', 'recordProvenance.sourceId')
    .leftJoin('externalIdentities', 'externalIdentities.id', 'recordProvenance.externalIdentityId')
    .select([
      'recordProvenance.recordId',
      'externalIdentities.kind as externalKind',
      'sources.name as sourceName',
      'sources.slug as sourceSlug',
    ])
    .where('recordProvenance.recordType', '=', 'interaction')
    .where('recordProvenance.recordId', 'in', [...interactionIds])
    .orderBy('recordProvenance.importedAt', 'desc')
    .orderBy('recordProvenance.createdAt', 'desc')
    .execute()

  for (const row of provenanceRows) {
    if (byInteraction.has(row.recordId)) continue
    if (!row.sourceName && !row.sourceSlug && !row.externalKind) continue
    byInteraction.set(row.recordId, {
      name: row.sourceName,
      slug: row.sourceSlug,
      externalKind: row.externalKind,
    })
  }

  return byInteraction
}

export async function recentInteractions(
  limit: number,
  asOfIso: string,
): Promise<BriefInteraction[]> {
  const rows: RecentInteractionRow[] = await db
    .selectFrom('interactions')
    .select(['id', 'title', 'kind', 'occurredAt', 'summary', 'bodyText'])
    .where('archivedAt', 'is', null)
    .where('occurredAt', 'is not', null)
    .where('occurredAt', '<=', asOfIso)
    .orderBy('occurredAt', 'desc')
    .orderBy('updatedAt', 'desc')
    .limit(limit)
    .execute()
  const ids = rows.map((row) => row.id)
  const [chunks, participants, sources] = await Promise.all([
    interactionChunkMap(ids),
    interactionParticipantMap(ids),
    interactionSourceMap(ids),
  ])

  return rows.map((interaction) => {
    const chunkExcerpt = chunks.get(interaction.id)?.join('\n\n')
    return {
      id: interaction.id,
      title: interaction.title,
      kind: interaction.kind,
      occurredAt: interaction.occurredAt,
      summary: clippedText(interaction.summary, INTERACTION_EXCERPT_CHARS),
      excerpt: clippedText(chunkExcerpt ?? interaction.bodyText, INTERACTION_EXCERPT_CHARS),
      source: sources.get(interaction.id) ?? null,
      participants: (participants.get(interaction.id) ?? []).slice(0, 8),
    }
  })
}
