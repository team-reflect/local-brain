import type { AiNotes, ExtractedFacts } from '@local-brain/db'
import { sql, type Selectable } from 'kysely'
import { db } from '../../db/client'
import { recordRefVisibleSql } from '../../retrieval/chunk-sources'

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
  const result = await sql<{ visible: number }>`
    SELECT ${recordRefVisibleSql(sql`${recordType}`, sql`${recordId}`)} AS "visible"
  `.execute(db)
  return Number(result.rows[0]?.visible) === 1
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
