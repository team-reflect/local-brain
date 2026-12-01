import type { ComponentType } from 'react'
import {
  Building2,
  Calendar,
  CheckSquare,
  FileText,
  Folder,
  Mail,
  MessageSquare,
  Paperclip,
  Sparkles,
  User,
} from 'lucide-react'
import {
  sanitizeSnippet,
  type RecordKind,
  type RecordPreview,
  type RecordPreviewKind,
  type SearchHit,
} from '@local-brain/core'

export type SpotlightFilter = 'all' | 'people' | 'tasks' | 'emails' | 'notes' | 'events' | 'projects'

export const SPOTLIGHT_FILTERS: ReadonlyArray<{ id: SpotlightFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'people', label: 'People' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'emails', label: 'Emails' },
  { id: 'notes', label: 'Notes' },
  { id: 'events', label: 'Events' },
  { id: 'projects', label: 'Projects' },
]

export interface PaletteRecordItem {
  type: 'record'
  key: string
  hit: SearchHit
  label: string
  meta: string | null
  snippet: string | null
  run: () => void
}

export interface PaletteCommandItem {
  type: 'command'
  key: string
  label: string
  hint: string | null
  run: () => void
}

export type PaletteItem = PaletteRecordItem | PaletteCommandItem

export const KIND_LABEL: Record<string, string> = {
  person: 'Person',
  organization: 'Organization',
  project: 'Project',
  task: 'Task',
  document: 'Document',
  interaction: 'Interaction',
  asset: 'File',
}

export function isEmailSubtitle(subtitle: string | null | undefined): boolean {
  return Boolean(subtitle && /^(email|gmail|mail|message)$/i.test(subtitle.trim()))
}

export function isEventSubtitle(subtitle: string | null | undefined): boolean {
  return Boolean(subtitle && /^(event|meeting|calendar|call)$/i.test(subtitle.trim()))
}

export function isPreviewKind(kind: RecordKind): kind is RecordPreviewKind {
  return kind !== 'memory'
}

export function matchesFilter(hit: SearchHit, filter: SpotlightFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'people':
      return hit.kind === 'person'
    case 'tasks':
      return hit.kind === 'task'
    case 'emails':
      return hit.kind === 'interaction' && isEmailSubtitle(hit.subtitle)
    case 'notes':
      return hit.kind === 'document'
    case 'events':
      return hit.kind === 'interaction' && isEventSubtitle(hit.subtitle)
    case 'projects':
      return hit.kind === 'project'
  }
}

export function countFilterHits(hits: readonly SearchHit[]): Record<SpotlightFilter, number> {
  const counts: Record<SpotlightFilter, number> = {
    all: hits.length,
    people: 0,
    tasks: 0,
    emails: 0,
    notes: 0,
    events: 0,
    projects: 0,
  }
  for (const hit of hits) {
    if (hit.kind === 'person') counts.people += 1
    else if (hit.kind === 'task') counts.tasks += 1
    else if (hit.kind === 'document') counts.notes += 1
    else if (hit.kind === 'project') counts.projects += 1
    else if (hit.kind === 'interaction') {
      if (isEmailSubtitle(hit.subtitle)) counts.emails += 1
      if (isEventSubtitle(hit.subtitle)) counts.events += 1
    }
  }
  return counts
}

export function formatSubtitleToken(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.includes(' ') || /[A-Z]/.test(trimmed)) return trimmed
  const normalized = trimmed.replace(/_/g, ' ')
  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

export function recordRowMeta(hit: SearchHit): string | null {
  const raw = hit.subtitle ? sanitizeSnippet(hit.subtitle, { maxLength: 60 }) : ''
  return raw ? formatSubtitleToken(raw) : (KIND_LABEL[hit.kind] ?? hit.kind)
}

export function iconForHit(
  kind: RecordKind,
  subtitle: string | null,
): ComponentType<{ className?: string }> {
  switch (kind) {
    case 'person':
      return User
    case 'organization':
      return Building2
    case 'project':
      return Folder
    case 'task':
      return CheckSquare
    case 'document':
      return FileText
    case 'interaction':
      return isEmailSubtitle(subtitle)
        ? Mail
        : isEventSubtitle(subtitle)
          ? Calendar
          : MessageSquare
    case 'asset':
      return Paperclip
    case 'memory':
      return Sparkles
  }
}

export function buildPreviewCopyText(
  item: PaletteRecordItem,
  preview: RecordPreview | null,
): { text: string; label: string } {
  if (preview?.kind === 'person') {
    if (preview.record.primaryPhone) return { text: preview.record.primaryPhone, label: 'Copy phone' }
    if (preview.record.primaryEmail) return { text: preview.record.primaryEmail, label: 'Copy email' }
  }
  const text = preview?.summary
    ? `${preview.title}\n${preview.summary}`
    : item.snippet
      ? `${item.label}\n${item.snippet.replace(/\[([^\]]+)\]/g, '$1')}`
      : item.label
  return { text, label: 'Copy' }
}
