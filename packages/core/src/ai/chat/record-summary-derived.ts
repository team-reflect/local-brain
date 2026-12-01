import type {
  AiNotes,
  ExtractedFacts,
  InteractionTranscripts,
  OrganizationProfiles,
} from '@local-brain/db'
import type { Selectable } from 'kysely'
import { db } from '../../db/client'
import { getAssetDetail } from '../../domains/assets/getters'
import { getInteraction } from '../../domains/interactions/getters'
import { getOrganization } from '../../domains/organizations/getters'
import { cleanMetadata, parseJsonField } from './record-summary-metadata'
import {
  isAiNoteAnchorVisible,
  isExtractedFactVisible,
  isVisibleArchived,
} from './record-visibility'

export interface RecordSummary {
  title: string | null
  date: string | null
  metadata: Record<string, unknown>
}

type AiNote = Selectable<AiNotes>
type ExtractedFact = Selectable<ExtractedFacts>
type InteractionTranscript = Selectable<InteractionTranscripts>
type OrganizationProfile = Selectable<OrganizationProfiles>

async function getAiNote(id: string): Promise<AiNote | undefined> {
  return db.selectFrom('aiNotes').selectAll().where('id', '=', id).executeTakeFirst()
}

async function getExtractedFact(id: string): Promise<ExtractedFact | undefined> {
  return db.selectFrom('extractedFacts').selectAll().where('id', '=', id).executeTakeFirst()
}

async function getInteractionTranscript(id: string): Promise<InteractionTranscript | undefined> {
  return db.selectFrom('interactionTranscripts').selectAll().where('id', '=', id).executeTakeFirst()
}

async function getOrganizationProfile(id: string): Promise<OrganizationProfile | undefined> {
  return db.selectFrom('organizationProfiles').selectAll().where('id', '=', id).executeTakeFirst()
}

export async function organizationProfileSummary(id: string): Promise<RecordSummary | undefined> {
  const profile = await getOrganizationProfile(id)
  if (!profile) return undefined
  const organization = await getOrganization(profile.organizationId)
  if (!organization || !isVisibleArchived(organization)) return undefined
  return {
    title: profile.oneLineDescription ?? profile.canonicalName ?? organization.name,
    date: profile.researchedAt ?? profile.updatedAt,
    metadata: cleanMetadata({
      organizationId: profile.organizationId,
      organizationName: organization.name,
      canonicalName: profile.canonicalName,
      website: profile.website,
      category: profile.category,
      whyItMatters: profile.whyItMatters,
      offerings: parseJsonField(profile.offeringsJson),
      notablePeople: parseJsonField(profile.notablePeopleJson),
      suggestedTags: parseJsonField(profile.suggestedTagsJson),
      reviewFlags: parseJsonField(profile.reviewFlagsJson),
      sourceUrls: parseJsonField(profile.sourceUrlsJson),
      model: profile.model,
      promptFingerprint: profile.promptFingerprint,
      researchedAt: profile.researchedAt,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
    }),
  }
}

export async function interactionTranscriptSummary(
  id: string,
): Promise<RecordSummary | undefined> {
  const transcript = await getInteractionTranscript(id)
  if (!transcript) return undefined
  const interaction = await getInteraction(transcript.interactionId)
  if (!interaction || !isVisibleArchived(interaction)) return undefined

  return {
    title: interaction.title,
    date: interaction.occurredAt ?? transcript.transcribedAt ?? transcript.updatedAt,
    metadata: cleanMetadata({
      interactionId: transcript.interactionId,
      interactionKind: interaction.kind,
      interactionTitle: interaction.title,
      interactionOccurredAt: interaction.occurredAt,
      format: transcript.format,
      language: transcript.language,
      recordingUrl: transcript.recordingUrl,
      storagePath: transcript.storagePath,
      sourceId: transcript.sourceId,
      sourceExternalId: transcript.sourceExternalId,
      transcribedBy: transcript.transcribedBy,
      transcribedAt: transcript.transcribedAt,
      contentHash: transcript.contentHash,
      metadata: parseJsonField(transcript.metadataJson),
      createdAt: transcript.createdAt,
      updatedAt: transcript.updatedAt,
    }),
  }
}

export async function aiNoteSummary(id: string): Promise<RecordSummary | undefined> {
  const note = await getAiNote(id)
  if (!note || !(await isAiNoteAnchorVisible(note))) return undefined
  return {
    title: note.title,
    date: note.generatedAt ?? note.updatedAt,
    metadata: cleanMetadata({
      kind: note.kind,
      interactionId: note.interactionId,
      documentId: note.documentId,
      subjectType: note.subjectType,
      subjectId: note.subjectId,
      contentFormat: note.contentFormat,
      model: note.model,
      promptFingerprint: note.promptFingerprint,
      sourceId: note.sourceId,
      metadata: parseJsonField(note.metadataJson),
      generatedAt: note.generatedAt,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    }),
  }
}

export async function extractedFactSummary(id: string): Promise<RecordSummary | undefined> {
  const fact = await getExtractedFact(id)
  if (!fact || !(await isExtractedFactVisible(fact))) return undefined
  return {
    title: fact.key,
    date: fact.observedAt ?? fact.updatedAt,
    metadata: cleanMetadata({
      subjectType: fact.subjectType,
      subjectId: fact.subjectId,
      key: fact.key,
      valueText: fact.valueText,
      valueJson: parseJsonField(fact.valueJson),
      confidence: fact.confidence,
      sourceRecordType: fact.sourceRecordType,
      sourceRecordId: fact.sourceRecordId,
      sourceExcerpt: fact.sourceExcerpt,
      observedAt: fact.observedAt,
      model: fact.model,
      promptFingerprint: fact.promptFingerprint,
      metadata: parseJsonField(fact.metadataJson),
      createdAt: fact.createdAt,
      updatedAt: fact.updatedAt,
    }),
  }
}

export async function assetSummary(id: string): Promise<RecordSummary | undefined> {
  const detail = await getAssetDetail(id)
  if (!detail) return undefined
  return {
    title: detail.asset.originalFilename ?? detail.asset.storagePath,
    date: detail.asset.updatedAt,
    metadata: cleanMetadata({
      kind: detail.asset.kind,
      mimeType: detail.asset.mimeType,
      byteSize: detail.asset.byteSize,
      contentHash: detail.asset.contentHash,
      storagePath: detail.asset.storagePath,
      originalFilename: detail.asset.originalFilename,
      originalPath: detail.asset.originalPath,
      originalUrl: detail.asset.originalUrl,
      width: detail.asset.width,
      height: detail.asset.height,
      text: detail.text,
      linkedRecords: detail.linkedRecords,
      createdAt: detail.asset.createdAt,
      updatedAt: detail.asset.updatedAt,
    }),
  }
}
