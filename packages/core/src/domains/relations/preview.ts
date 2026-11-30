import { sanitizeSnippet } from '../../text/sanitize-snippet'
import { getAssetDetail, type AssetDetail } from '../assets/getters'
import { getDocument, type Document } from '../documents/getters'
import {
  getInteraction,
  listInteractionParticipants,
  type Interaction,
  type InteractionParticipant,
} from '../interactions/getters'
import { getOrganization, type Organization } from '../organizations/getters'
import { getPerson, type Person } from '../people/getters'
import { getProject, type Project } from '../projects/getters'
import { getTask, type Task } from '../tasks/getters'
import {
  getDocumentLinks,
  getInteractionLinks,
  getOrganizationLinks,
  getPersonLinks,
  getProjectLinks,
  getTaskLinks,
  type DocumentLinks,
  type InteractionLinks,
  type OrganizationLinks,
  type PersonLinks,
  type ProjectLinks,
  type TaskLinks,
} from './getters'

/** Navigable record kinds supported by Spotlight previews and Inspector sheets. */
export type RecordPreviewKind =
  | 'person'
  | 'organization'
  | 'project'
  | 'task'
  | 'document'
  | 'interaction'
  | 'asset'

export interface RecordPreviewMeta {
  label: string
  value: string
}

export interface RecordPreviewBase {
  kind: RecordPreviewKind
  id: string
  title: string
  subtitle: string | null
  /** Sanitized short preview text for Spotlight and compact sheets. */
  summary: string | null
  /** Primary date associated with the record (ISO 8601), if available. */
  date: string | null
  /** Compact key-value metadata badges. */
  meta: RecordPreviewMeta[]
}

export type RecordPreview =
  | (RecordPreviewBase & { kind: 'person'; record: Person; links: PersonLinks })
  | (RecordPreviewBase & { kind: 'organization'; record: Organization; links: OrganizationLinks })
  | (RecordPreviewBase & { kind: 'project'; record: Project; links: ProjectLinks })
  | (RecordPreviewBase & { kind: 'task'; record: Task; links: TaskLinks })
  | (RecordPreviewBase & { kind: 'document'; record: Document; links: DocumentLinks })
  | (RecordPreviewBase & {
      kind: 'interaction'
      record: Interaction
      links: InteractionLinks
      participants: InteractionParticipant[]
    })
  | (RecordPreviewBase & { kind: 'asset'; record: AssetDetail })

const PREVIEW_MAX_LENGTH = 280

function cleanSummary(...candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    const cleaned = sanitizeSnippet(candidate, { maxLength: PREVIEW_MAX_LENGTH })
    if (cleaned.length > 0) return cleaned
  }
  return null
}

function pushMeta(meta: RecordPreviewMeta[], label: string, value: string | number | null | undefined): void {
  if (value === null || value === undefined) return
  const text = String(value).trim()
  if (text.length > 0) meta.push({ label, value: text })
}

/**
 * Load a typed record plus its linked-record neighborhood and sanitized preview
 * fields for Spotlight 2.0 and slide-over Inspector Sheets.
 */
export async function getRecordPreview(
  kind: RecordPreviewKind,
  id: string,
): Promise<RecordPreview | null> {
  switch (kind) {
    case 'person': {
      const [record, links] = await Promise.all([getPerson(id), getPersonLinks(id)])
      if (!record) return null
      const meta: RecordPreviewMeta[] = []
      pushMeta(meta, 'Email', record.primaryEmail)
      pushMeta(meta, 'Strength', record.relationshipStrength)
      pushMeta(meta, 'Last seen', record.lastSeenAt?.slice(0, 10))
      pushMeta(meta, 'Location', record.location ?? ([record.city, record.country].filter(Boolean).join(', ') || null))
      return {
        kind: 'person',
        id: record.id,
        title: record.fullName,
        subtitle: record.headline ?? record.currentTitle ?? null,
        summary: cleanSummary(record.summary, record.notes),
        date: record.lastSeenAt ?? record.updatedAt,
        meta,
        record,
        links,
      }
    }
    case 'organization': {
      const [record, links] = await Promise.all([getOrganization(id), getOrganizationLinks(id)])
      if (!record) return null
      const meta: RecordPreviewMeta[] = []
      pushMeta(meta, 'Kind', record.kind)
      pushMeta(meta, 'Industry', record.industry)
      pushMeta(meta, 'Domain', record.domain)
      pushMeta(meta, 'Location', record.location ?? ([record.hqCity, record.hqCountry].filter(Boolean).join(', ') || null))
      return {
        kind: 'organization',
        id: record.id,
        title: record.name,
        subtitle: record.headline ?? record.kind ?? null,
        summary: cleanSummary(record.summary, record.notes),
        date: record.updatedAt,
        meta,
        record,
        links,
      }
    }
    case 'project': {
      const [record, links] = await Promise.all([getProject(id), getProjectLinks(id)])
      if (!record) return null
      const meta: RecordPreviewMeta[] = []
      pushMeta(meta, 'Status', record.status)
      pushMeta(meta, 'Target', record.targetDate?.slice(0, 10))
      pushMeta(meta, 'Tasks', links.tasks.length > 0 ? links.tasks.length : null)
      pushMeta(meta, 'People', links.people.length > 0 ? links.people.length : null)
      return {
        kind: 'project',
        id: record.id,
        title: record.name,
        subtitle: record.status,
        summary: cleanSummary(record.summary, record.notes),
        date: record.targetDate ?? record.updatedAt,
        meta,
        record,
        links,
      }
    }
    case 'task': {
      const [record, links] = await Promise.all([getTask(id), getTaskLinks(id)])
      if (!record) return null
      const projectTitle = links.projects[0]?.title ?? null
      const meta: RecordPreviewMeta[] = []
      pushMeta(meta, 'Status', record.status)
      pushMeta(meta, 'Due', record.dueAt?.slice(0, 10))
      pushMeta(meta, 'Project', projectTitle)
      pushMeta(meta, 'Priority', record.priority !== null ? `P${record.priority}` : null)
      return {
        kind: 'task',
        id: record.id,
        title: record.title,
        subtitle: projectTitle ?? record.status,
        summary: cleanSummary(record.description),
        date: record.dueAt ?? record.scheduledFor ?? record.updatedAt,
        meta,
        record,
        links,
      }
    }
    case 'document': {
      const [record, links] = await Promise.all([getDocument(id), getDocumentLinks(id)])
      if (!record) return null
      const meta: RecordPreviewMeta[] = []
      pushMeta(meta, 'Kind', record.kind)
      pushMeta(meta, 'Authored', record.authoredAt?.slice(0, 10))
      pushMeta(meta, 'Updated', record.updatedAt.slice(0, 10))
      return {
        kind: 'document',
        id: record.id,
        title: record.title ?? '(untitled)',
        subtitle: record.kind,
        summary: cleanSummary(record.summary, record.bodyText),
        date: record.occurredAt ?? record.authoredAt ?? record.updatedAt,
        meta,
        record,
        links,
      }
    }
    case 'interaction': {
      const [record, links, participants] = await Promise.all([
        getInteraction(id),
        getInteractionLinks(id),
        listInteractionParticipants(id),
      ])
      if (!record) return null
      const meta: RecordPreviewMeta[] = []
      pushMeta(meta, 'Kind', record.kind)
      pushMeta(meta, 'Date', record.occurredAt?.slice(0, 10))
      pushMeta(meta, 'Location', record.location)
      pushMeta(
        meta,
        'People',
        participants.length > 0 ? participants.map((p) => p.fullName).slice(0, 3).join(', ') : null,
      )
      return {
        kind: 'interaction',
        id: record.id,
        title: record.title ?? record.kind,
        subtitle: record.kind,
        summary: cleanSummary(record.summary, record.bodyText),
        date: record.occurredAt ?? record.updatedAt,
        meta,
        record,
        links,
        participants,
      }
    }
    case 'asset': {
      const record = await getAssetDetail(id)
      if (!record) return null
      const meta: RecordPreviewMeta[] = []
      pushMeta(meta, 'Type', record.asset.mimeType ?? record.asset.kind)
      pushMeta(meta, 'Size', `${record.asset.byteSize} B`)
      if (record.linkedRecords.length > 0) {
        pushMeta(meta, 'Linked', record.linkedRecords.length)
      }
      return {
        kind: 'asset',
        id: record.asset.id,
        title: record.asset.originalFilename?.trim() || record.asset.storagePath,
        subtitle: record.asset.mimeType ?? record.asset.kind,
        summary: cleanSummary(record.asset.originalPath, record.asset.originalUrl),
        date: record.asset.updatedAt,
        meta,
        record,
      }
    }
  }
}
