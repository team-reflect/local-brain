import type { Compilable } from 'kysely'
import { db, dbForDatabase } from '../db/client'
import { batch } from '../db/commands'
import { activeDatabaseIdentity, type DatabaseIdentity } from '../db/identity'
import { newId } from '../db/id'
import { type LinkEntityType, sourceLinkInsert } from '../extraction/source-links'
import { normalizeText } from './chunk'
import { contentChunkProjection } from './content-projection'
import { contentHash } from './hash'
import { markForExtraction } from './extraction-queue'
import { recomputeRelationshipIntelligence } from '../domains/relationships/recompute'
import { squish } from '../text/normalize'
import { validateNewDocument } from '../domains/documents/validators'
import { validateNewInteraction } from '../domains/interactions/validators'

/**
 * Ingestion: turn pasted/imported text into a `document` or `interaction` with
 * readable body text, derived `content_chunks`, and optional links to people /
 * organizations / projects / tasks — all in one Rust transaction so a record is
 * never half-imported. Content is hashed (SHA-256) for duplicate detection.
 */

export interface IngestLinks {
  people?: readonly string[]
  organizations?: readonly string[]
  projects?: readonly string[]
  tasks?: readonly string[]
}

export interface IngestResult {
  id: string
  /** True when an un-archived record with the same content hash already existed. */
  isDuplicate: boolean
  /** Chunks written (0 when a duplicate was found and skipped). */
  chunkCount: number
}

interface BaseIngestInput {
  bodyText: string
  title?: string | null
  summary?: string | null
  originalPath?: string | null
  originalUrl?: string | null
  links?: IngestLinks
  /** Import anyway even if the content hash already exists (default: false). */
  allowDuplicate?: boolean
}

export interface IngestDocumentInput extends BaseIngestInput {
  kind?: string | null
  mimeType?: string | null
  authoredAt?: string | null
}

export interface IngestInteractionInput extends BaseIngestInput {
  kind?: string
  occurredAt?: string | null
  location?: string | null
  externalId?: string | null
}

/**
 * Lookup an existing, non-archived record by content hash. Every empty body has
 * the same hash, so a title-only record must also match by title.
 */
async function findDuplicate(
  table: 'documents' | 'interactions',
  hash: string,
  titleOnly: string | null,
  identity: DatabaseIdentity,
): Promise<string | undefined> {
  let query = dbForDatabase(identity)
    .selectFrom(table)
    .select('id')
    .where('contentHash', '=', hash)
    .where('archivedAt', 'is', null)
  if (titleOnly !== null) query = query.where('title', '=', titleOnly)
  const row = await query.limit(1).executeTakeFirst()
  return row?.id
}

export async function ingestDocument(input: IngestDocumentInput): Promise<IngestResult> {
  const identity = await activeDatabaseIdentity()
  const { body, hash, dup } = await prepare('documents', input, identity)

  // Apply the same write contract as `createDocument` *before* the duplicate
  // short-circuit: normalize the title/body and reject a record with neither, so
  // a whitespace-only paste/import cannot return `isDuplicate` against an
  // existing empty-body hash instead of throwing. The chunk/hash path keeps
  // using the already-normalized `body` so dedupe keys stay identical to the
  // CLI's.
  const fields = validateNewDocument({
    title: input.title ?? null,
    bodyText: body,
    kind: input.kind ?? null,
    summary: input.summary ?? null,
    originalUrl: input.originalUrl ?? null,
  })

  if (dup && !input.allowDuplicate) return { id: dup, isDuplicate: true, chunkCount: 0 }

  const id = newId()
  const chunks = await contentChunkProjection('document', id, body, {
    databaseIdentity: identity,
    readExisting: false,
  })
  const statements: Compilable[] = [
    db.insertInto('documents').values({
      id,
      title: fields.title,
      kind: fields.kind ?? null,
      bodyText: fields.bodyText,
      summary: fields.summary ?? null,
      mimeType: input.mimeType ?? null,
      originalPath: input.originalPath ?? null,
      originalUrl: fields.originalUrl ?? null,
      authoredAt: input.authoredAt ?? null,
      contentHash: hash,
    }),
    ...chunks.statements,
    ...linkStatements('document', id, input.links),
  ]
  await batch(statements, identity)
  markForExtraction('document', id, identity)
  return { id, isDuplicate: Boolean(dup), chunkCount: chunks.chunkCount }
}

export async function ingestInteraction(input: IngestInteractionInput): Promise<IngestResult> {
  const identity = await activeDatabaseIdentity()
  const { body, hash, dup } = await prepare('interactions', input, identity)

  // Same write contract as `createInteraction` (mirrors `ingestDocument`):
  // normalize title/body and reject a record with neither, *before* the
  // duplicate short-circuit so a whitespace-only paste/import throws rather than
  // returning `isDuplicate` against an existing empty-body hash. `kind` is left
  // to the caller, as in the validator, since it is `NOT NULL DEFAULT 'note'`.
  const fields = validateNewInteraction({
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    title: input.title ?? null,
    bodyText: body,
    summary: input.summary ?? null,
    location: input.location ?? null,
    externalId: input.externalId ?? null,
    originalUrl: input.originalUrl ?? null,
  })

  if (dup && !input.allowDuplicate) return { id: dup, isDuplicate: true, chunkCount: 0 }

  const id = newId()
  const chunks = await contentChunkProjection('interaction', id, body, {
    databaseIdentity: identity,
    readExisting: false,
  })
  const statements: Compilable[] = [
    db.insertInto('interactions').values({
      id,
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      title: fields.title,
      bodyText: fields.bodyText,
      summary: fields.summary ?? null,
      occurredAt: input.occurredAt ?? null,
      location: fields.location ?? null,
      externalId: fields.externalId ?? null,
      originalPath: input.originalPath ?? null,
      originalUrl: fields.originalUrl ?? null,
      contentHash: hash,
    }),
    ...chunks.statements,
    ...linkStatements('interaction', id, input.links),
  ]
  await batch(statements, identity)
  markForExtraction('interaction', id, identity)
  // A new interaction refreshes its participants' relationship hints (step 9).
  for (const personId of input.links?.people ?? []) {
    await recomputeRelationshipIntelligence(personId, { databaseIdentity: identity })
  }
  return { id, isDuplicate: Boolean(dup), chunkCount: chunks.chunkCount }
}

async function prepare(
  table: 'documents' | 'interactions',
  input: BaseIngestInput,
  identity: DatabaseIdentity,
): Promise<{ body: string; hash: string; dup: string | undefined }> {
  const body = normalizeText(input.bodyText)
  const hash = await contentHash(body)
  const titleOnly = body ? null : squish(input.title ?? '')
  const dup = await findDuplicate(table, hash, titleOnly, identity)
  return { body, hash, dup }
}

/** Map the plural {@link IngestLinks} keys to the shared entity-type names. */
const LINK_KEYS: ReadonlyArray<readonly [LinkEntityType, keyof IngestLinks]> = [
  ['person', 'people'],
  ['organization', 'organizations'],
  ['project', 'projects'],
  ['task', 'tasks'],
]

/**
 * Join-row inserts linking a source record to the user-picked entities, built
 * through the shared {@link sourceLinkInsert} topology so ingestion and the
 * extraction merge write identical rows.
 */
function linkStatements(
  recordType: 'document' | 'interaction',
  recordId: string,
  links: IngestLinks = {},
): Compilable[] {
  const statements: Compilable[] = []
  for (const [entityType, key] of LINK_KEYS) {
    for (const entityId of links[key] ?? []) {
      statements.push(sourceLinkInsert(recordType, recordId, entityType, entityId))
    }
  }
  return statements
}
