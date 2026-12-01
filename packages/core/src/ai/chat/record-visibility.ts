import type { AiNotes, ExtractedFacts } from '@local-brain/db'
import type { Selectable } from 'kysely'
import { db } from '../../db/client'
import { getAssetDetail } from '../../domains/assets/getters'
import { getDocument } from '../../domains/documents/getters'
import { getInteraction } from '../../domains/interactions/getters'
import { getMemory } from '../../domains/memories/getters'
import { getOrganization } from '../../domains/organizations/getters'
import { getPerson } from '../../domains/people/getters'
import { getProject } from '../../domains/projects/getters'
import { getTask } from '../../domains/tasks/getters'

type AiNote = Selectable<AiNotes>
type ExtractedFact = Selectable<ExtractedFacts>

export function isVisibleArchived(value: { archivedAt: string | null }): boolean {
  return value.archivedAt === null
}

/**
 * Whether a polymorphic `(recordType, recordId)` target exists and is not
 * archived. Unknown namespaces (for example `daily_brief`) have no typed
 * archive lifecycle and remain visible.
 */
export async function isRecordRefVisible(
  recordType: string,
  recordId: string,
): Promise<boolean> {
  switch (recordType) {
    case 'person': {
      const person = await getPerson(recordId)
      return person !== undefined && isVisibleArchived(person)
    }
    case 'organization': {
      const organization = await getOrganization(recordId)
      return organization !== undefined && isVisibleArchived(organization)
    }
    case 'organization_profile': {
      const profile = await db
        .selectFrom('organizationProfiles')
        .select('organizationId')
        .where('id', '=', recordId)
        .executeTakeFirst()
      if (!profile) return false
      const organization = await getOrganization(profile.organizationId)
      return organization !== undefined && isVisibleArchived(organization)
    }
    case 'project': {
      const project = await getProject(recordId)
      return project !== undefined && isVisibleArchived(project)
    }
    case 'task': {
      const task = await getTask(recordId)
      return task !== undefined && isVisibleArchived(task)
    }
    case 'document': {
      const document = await getDocument(recordId)
      return document !== undefined && isVisibleArchived(document)
    }
    case 'interaction': {
      const interaction = await getInteraction(recordId)
      return interaction !== undefined && isVisibleArchived(interaction)
    }
    case 'interaction_transcript': {
      const transcript = await db
        .selectFrom('interactionTranscripts')
        .select('interactionId')
        .where('id', '=', recordId)
        .executeTakeFirst()
      if (!transcript) return false
      const interaction = await getInteraction(transcript.interactionId)
      return interaction !== undefined && isVisibleArchived(interaction)
    }
    case 'memory': {
      const memory = await getMemory(recordId)
      return memory !== undefined && isVisibleArchived(memory)
    }
    case 'asset':
      return (await getAssetDetail(recordId)) !== undefined
    default:
      return true
  }
}

/**
 * Whether an AI note's exactly-one parent/subject anchor is still visible.
 * Unknown subject namespaces (for example `daily_brief`) have no typed archive
 * lifecycle, so they preserve the note's existing visibility.
 */
export async function isAiNoteAnchorVisible(note: AiNote): Promise<boolean> {
  const hasSubject = note.subjectType !== null && note.subjectId !== null
  const anchorCount =
    Number(note.interactionId !== null) +
    Number(note.documentId !== null) +
    Number(hasSubject)
  if (anchorCount !== 1) return false

  if (note.interactionId !== null) {
    return isRecordRefVisible('interaction', note.interactionId)
  }
  if (note.documentId !== null) {
    return isRecordRefVisible('document', note.documentId)
  }
  if (note.subjectType === null || note.subjectId === null) return false
  return isRecordRefVisible(note.subjectType, note.subjectId)
}

/**
 * Whether an extracted fact is unarchived and both its subject and (if set)
 * its source record remain visible.
 */
export async function isExtractedFactVisible(fact: ExtractedFact): Promise<boolean> {
  if (!isVisibleArchived(fact)) return false
  if (!(await isRecordRefVisible(fact.subjectType, fact.subjectId))) return false
  if (fact.sourceRecordType !== null && fact.sourceRecordId !== null) {
    return isRecordRefVisible(fact.sourceRecordType, fact.sourceRecordId)
  }
  return true
}
