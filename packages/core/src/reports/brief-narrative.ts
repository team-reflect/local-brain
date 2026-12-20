import { db } from '../db/client'
import type { Task } from '../domains/tasks/getters'
import { isOpenTaskStatus } from '../domains/tasks/lifecycle'
import { sanitizeSnippet } from '../text/sanitize-snippet'
import type { ChangedRecord } from './changes'

/** A persisted record cited by one thought in the daily brief. */
export type BriefReference = Pick<ChangedRecord, 'kind' | 'id'>

/** A short reading view plus the original Markdown for longer, older briefs. */
export interface BriefNarrative {
  text: string
  sources: BriefReference[]
  details: string | null
}

const CITATION = /\[\[record:([^\]\s]+)\]\]/g
const SECTION = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\|)/
const MAX_WORDS = 75
const MAX_SOURCES = 12

function reference(value: string): BriefReference | null {
  const [, kind, id] = /^([a-z]+):([\w-]+)(?:#[\w-]+)?$/.exec(value) ?? []
  if (!id) return null
  switch (kind) {
    case 'task':
    case 'interaction':
    case 'document':
    case 'project':
    case 'person':
    case 'organization':
      return { kind, id }
    default:
      return null
  }
}

/** Reject ungrounded citations and verbose output before replacing a saved note. */
export function validateBriefNarrative(raw: string, allowed: ReadonlySet<string>): string {
  const content = raw.trim()
  const lines = content.split(/\r?\n/).filter((line) => line.trim())
  const prose = content.replace(CITATION, '').trim()
  if (!prose) throw new Error('The provider returned an empty daily brief. Try again.')
  if (
    lines.length > 3 ||
    lines.some((line) => SECTION.test(line)) ||
    prose.split(/\s+/).length > MAX_WORDS ||
    prose.includes('```')
  ) {
    throw new Error('The provider returned a list or a long brief. Try generating it again.')
  }
  for (const line of lines) {
    const citations = Array.from(line.matchAll(CITATION), ([token]) => token)
    const text = line.replace(CITATION, '').trim()
    if (
      !text ||
      text.includes('[[record:') ||
      (allowed.size > 0 && citations.length === 0) ||
      citations.some((token) => !allowed.has(token))
    ) {
      throw new Error('The provider returned a brief without matching sources. Try again.')
    }
  }
  return lines.map((line) => line.trim()).join('\n\n')
}

/**
 * Keep each recommendation tied to its own task. Completion and rollback change
 * the visible thoughts, never the stored note or the user's AI usage.
 */
export function briefNarrative(content: string, tasks?: readonly Task[]): BriefNarrative {
  const body = content.trim().replace(/^#?\s*(?:\*\*|__)?daily brief\b[^\n]*\n/i, '').trim()
  const openIds = tasks && new Set(
    tasks.filter((task) => !task.archivedAt && isOpenTaskStatus(task.status)).map((task) => task.id),
  )
  const sources = new Map<string, BriefReference>()
  const lines: string[] = []
  for (const line of body.split(/\r?\n/)) {
    const refs: BriefReference[] = []
    const text = line.replace(CITATION, (_, value: string) => {
      const ref = reference(value)
      if (ref) refs.push(ref)
      return ''
    }).trim()
    if (!text) continue
    const taskRefs = refs.filter((ref) => ref.kind === 'task')
    if (openIds && taskRefs.length && taskRefs.every((ref) => !openIds.has(ref.id))) continue
    for (const ref of refs) {
      if (ref.kind === 'task' && openIds && !openIds.has(ref.id)) continue
      if (sources.size < MAX_SOURCES) sources.set(`${ref.kind}:${ref.id}`, ref)
    }
    lines.push(text)
  }

  const prose = lines.join(' ')
  if (!prose && body) {
    return { text: 'No remaining items in this brief.', sources: [], details: null }
  }
  if (lines.some((line) => SECTION.test(line)) || lines.length > 3 || prose.split(/\s+/).length > MAX_WORDS) {
    // Older automations sometimes wrote only headings and lists, with no lead.
    const lead = lines.find((line) => !line.startsWith('#'))?.replace(/^([-*+]|\d+[.)])\s+/, '') ?? ''
    // A common old bullet starts with a bold task title and inline status tags.
    const context = lead.replace(/^\*\*.+?(?::\*\*|\*\*:)\s+/, '').replaceAll('`', '')
    return {
      text: sanitizeSnippet(context, { maxLength: 230 }),
      sources: [],
      details: body.replace(CITATION, ''),
    }
  }
  return {
    text: [lines[0], lines.slice(1).join(' ')].filter(Boolean).join('\n\n'),
    sources: [...sources.values()],
    details: null,
  }
}

/** Look up only display titles, in batches. Today already has the live task list. */
export async function briefSourceTitles(refs: readonly BriefReference[]): Promise<Record<string, string>> {
  const titles: Record<string, string> = {}
  const kinds = new Set(refs.map((ref) => ref.kind))
  await Promise.all([...kinds].map(async (kind) => {
    if (kind === 'task') return
    const ids = refs.filter((ref) => ref.kind === kind).map((ref) => ref.id)
    const queries = {
      person: () => db.selectFrom('people').select(['id', 'fullName as title'])
        .where('id', 'in', ids).where('archivedAt', 'is', null).execute(),
      organization: () => db.selectFrom('organizations').select(['id', 'name as title'])
        .where('id', 'in', ids).where('archivedAt', 'is', null).execute(),
      project: () => db.selectFrom('projects').select(['id', 'name as title'])
        .where('id', 'in', ids).where('archivedAt', 'is', null).execute(),
      interaction: () => db.selectFrom('interactions').select(['id', 'title'])
        .where('id', 'in', ids).where('archivedAt', 'is', null).execute(),
      document: () => db.selectFrom('documents').select(['id', 'title'])
        .where('id', 'in', ids).where('archivedAt', 'is', null).execute(),
    }
    for (const row of await queries[kind]()) {
      titles[`${kind}:${row.id}`] = row.title?.trim() || 'Untitled ' + kind
    }
  }))
  return titles
}
