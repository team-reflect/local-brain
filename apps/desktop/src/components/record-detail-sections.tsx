import { useState, type ReactNode } from 'react'
import {
  isOpenTaskStatus,
  localDateString,
  type ExternalIdentitySummary,
  type LinkedRecord,
  type LinkedTask,
  type OrganizationProfile,
  type PersonAffiliation,
  type PersonEmail,
  type PersonPhone,
  type RecordProvenanceSummary,
} from '@local-brain/core'
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react'
import { metaText, sectionLabel } from '../lib/ui'
import { cn } from '../lib/utils'
import { routeForRecord, type Route } from '../routing/route'
import { Badge } from './badge'
import { CopyChip } from './detail-fields'
import type { InspectorTarget, InspectorTargetKind } from './inspector-sheet'
import { Section } from './section'
import { TaskList } from './task-list'

interface DetailRow {
  id: string
  title: ReactNode
  subtitle?: ReactNode
  meta?: ReactNode
  body?: ReactNode
}

const INSPECTABLE_KINDS = new Set<InspectorTargetKind>([
  'task',
  'person',
  'organization',
  'document',
  'interaction',
  'project',
])

const MULTILINE_FRONTMATTER_RE = /^\s*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/
const INLINE_FRONTMATTER_RE = /^\s*---\s+(?=[\s\S]*?:)[\s\S]*?\s+---(?:\s+|$)/
const LINE_UUID_PIPE_RE = /^([ \t]*)[0-9a-f][0-9a-f-]{5,}[ \t]*\|[ \t]*/gim

const trimDate = (value: string | null | undefined): string | null =>
  value ? (value.includes('T') ? value.slice(0, 10) : value) : null

const compact = (values: Array<string | null | undefined>, separator = ', '): string | null =>
  values.filter((value): value is string => Boolean(value)).join(separator) || null

const normalizeUrl = (value: string): string =>
  /^https?:\/\//i.test(value) ? value : `https://${value}`

function jsonItems(value: string | null): string[] {
  if (!value) return []
  let parsed: unknown = value
  try {
    parsed = JSON.parse(value)
  } catch {
    return [value]
  }
  if (parsed === null) return []
  if (Array.isArray(parsed)) {
    return parsed
      .map((item) =>
        typeof item === 'string'
          ? item
          : typeof item === 'number' || typeof item === 'boolean'
            ? String(item)
            : JSON.stringify(item),
      )
      .filter((item) => item.length > 0)
  }
  if (typeof parsed === 'object') {
    return Object.entries(parsed)
      .map(([key, item]) => `${key}: ${typeof item === 'string' ? item : JSON.stringify(item)}`)
      .filter((item) => item.length > 0)
  }
  return [String(parsed)]
}

/** Normalize a relationship strength value (1–5 or 0–100) into a 0–5 dot count. */
export function normalizeStrengthLevel(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0
  if (value <= 5) return Math.min(5, Math.max(1, Math.round(value)))
  return Math.min(5, Math.max(1, Math.round(value / 20)))
}

/** Compact 5-dot visual relationship strength meter shared across Network & Person dossiers. */
export function StrengthMeter({
  strength,
  showLabel = false,
  className,
}: {
  strength: number | null | undefined
  showLabel?: boolean
  className?: string
}): ReactNode {
  const level = normalizeStrengthLevel(strength)
  if (level === 0) return null
  return (
    <span
      role="img"
      aria-label={`Relationship strength ${level} of 5`}
      title={`Strength ${level}/5`}
      className={cn('inline-flex items-center gap-1', className)}
    >
      <span className="inline-flex items-center gap-0.5">
        {[0, 1, 2, 3, 4].map((index) => (
          <span
            key={index}
            aria-hidden
            className={cn(
              'inline-block size-1.5 rounded-full transition-colors',
              index < level ? 'bg-primary' : 'bg-border',
            )}
          />
        ))}
      </span>
      {showLabel ? (
        <span className="lb-tabular font-mono text-[11px] text-muted-foreground">{level}/5</span>
      ) : null}
    </span>
  )
}

/**
 * Format a past interaction timestamp (`<= now`) into a calm, compact label
 * (`Today`, `Yesterday`, `3d ago`, `Jun 12`, or `Jun 12, 2025`). Returns `null`
 * for empty, invalid, or future timestamps.
 */
export function formatLastSeen(
  iso: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!iso) return null
  const parsedMs = Date.parse(iso)
  if (Number.isNaN(parsedMs) || parsedMs > now.getTime()) return null

  const diffDays = Math.floor((now.getTime() - parsedMs) / 86_400_000)
  if (diffDays <= 0) return 'Today'
  if (diffDays === 1) return 'Yesterday'
  if (diffDays < 7) return `${diffDays}d ago`

  const date = new Date(parsedMs)
  const sameYear = date.getUTCFullYear() === now.getUTCFullYear()
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  })
}

/** Filter linked interactions strictly to past/present (`<= now`), excluding future events. */
export function filterPastLinkedInteractions(
  interactions: readonly LinkedRecord[],
  now: Date = new Date(),
): LinkedRecord[] {
  const nowMs = now.getTime()
  const todayIso = localDateString(now)
  return interactions.filter((record) => {
    const raw = record.subtitle?.trim()
    if (!raw || !/^\d{4}-\d{2}-\d{2}/.test(raw)) return true
    if (raw.includes('T')) {
      const parsed = Date.parse(raw)
      return Number.isNaN(parsed) ? true : parsed <= nowMs
    }
    return raw.slice(0, 10) <= todayIso
  })
}

/** Strip YAML frontmatter and Reflect UUID pipe prefixes while preserving readable paragraphs. */
export function formatBodyProse(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .replace(MULTILINE_FRONTMATTER_RE, '')
    .replace(INLINE_FRONTMATTER_RE, '')
    .replace(LINE_UUID_PIPE_RE, '$1')
    .trim()
}

/** Open a linked record in the slide-over inspector when supported, falling back to routing. */
export function openLinkedRecord(
  record: LinkedRecord,
  openInspector: (target: InspectorTarget) => void,
  navigate: (route: Route) => void,
): void {
  if (INSPECTABLE_KINDS.has(record.kind as InspectorTargetKind)) {
    openInspector({ kind: record.kind as InspectorTargetKind, id: record.id })
    return
  }
  const route = routeForRecord(record.kind, record.id)
  if (route) navigate(route)
}

/** Active-first linked tasks for Smart Dossiers with completed tasks collapsed by default. */
export function DossierTasksSection({
  title = 'Active tasks',
  tasks,
  onUnlink,
  onOpenTask,
}: {
  title?: string
  tasks: readonly LinkedTask[]
  onUnlink?: (record: LinkedRecord) => void
  onOpenTask?: (task: LinkedTask) => void
}): ReactNode {
  const [showCompleted, setShowCompleted] = useState(false)
  if (tasks.length === 0) return null

  const activeTasks = tasks.filter((task) => isOpenTaskStatus(task.status))
  const completedTasks = tasks.filter((task) => !isOpenTaskStatus(task.status))

  return (
    <Section title={activeTasks.length > 0 ? title : 'Tasks'}>
      <div className="flex flex-col gap-2">
        {activeTasks.length > 0 ? (
          <TaskList
            tasks={activeTasks}
            {...(onOpenTask ? { onOpen: onOpenTask } : {})}
            {...(onUnlink ? { onUnlink } : {})}
          />
        ) : null}

        {completedTasks.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div>
              <button
                type="button"
                aria-expanded={showCompleted}
                onClick={() => setShowCompleted((current) => !current)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
              >
                {showCompleted ? (
                  <ChevronDown aria-hidden className="size-3.5" />
                ) : (
                  <ChevronRight aria-hidden className="size-3.5" />
                )}
                <span>
                  {showCompleted
                    ? 'Hide completed tasks'
                    : `Show ${completedTasks.length} completed ${completedTasks.length === 1 ? 'task' : 'tasks'}`}
                </span>
              </button>
            </div>
            {showCompleted ? (
              <TaskList
                tasks={completedTasks}
                {...(onOpenTask ? { onOpen: onOpenTask } : {})}
                {...(onUnlink ? { onUnlink } : {})}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </Section>
  )
}

function JsonList({ value }: { value: string | null }): ReactNode {
  const items = jsonItems(value)
  if (items.length === 0) return null
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item) => (
        <li key={item} className="text-sm leading-5 text-foreground">
          {item}
        </li>
      ))}
    </ul>
  )
}

function ExternalAnchor({ href, children }: { href: string; children: ReactNode }): ReactNode {
  return (
    <a
      href={normalizeUrl(href)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-w-0 items-center gap-1 text-foreground underline-offset-2 hover:underline"
    >
      <span className="truncate">{children}</span>
      <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
    </a>
  )
}

export function DetailNote({ title, children }: { title: string; children?: string | null }): ReactNode {
  const prose = formatBodyProse(children)
  if (!prose) return null
  return (
    <Section title={title}>
      <p className="lb-prose whitespace-pre-wrap text-sm leading-relaxed text-foreground">{prose}</p>
    </Section>
  )
}

export function DetailLink({ href }: { href?: string | null }): ReactNode {
  if (!href) return '—'
  return <ExternalAnchor href={href}>{href}</ExternalAnchor>
}

export function DetailRows({ title, rows }: { title: string; rows: DetailRow[] }): ReactNode {
  const visible = rows.filter(
    (row) => row.title !== null && row.title !== undefined && row.title !== '',
  )
  if (visible.length === 0) return null
  return (
    <Section title={title}>
      <ul className="divide-y divide-border/70 border-y border-border/70">
        {visible.map((row) => (
          <li key={row.id} className="flex items-start justify-between gap-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <div className="min-w-0 truncate text-sm text-foreground">{row.title}</div>
                {row.subtitle ? (
                  <div className="shrink-0 text-xs text-muted-foreground">{row.subtitle}</div>
                ) : null}
              </div>
              {row.body ? <div className="mt-1 text-sm leading-5 text-foreground">{row.body}</div> : null}
            </div>
            {row.meta ? <div className={cn('shrink-0 pt-0.5', metaText)}>{row.meta}</div> : null}
          </li>
        ))}
      </ul>
    </Section>
  )
}

export function PersonContactSection({
  emails,
  phones,
  excludeEmails,
  excludePhones,
}: {
  emails?: PersonEmail[] | undefined
  phones?: PersonPhone[] | undefined
  excludeEmails?: ReadonlySet<string> | undefined
  excludePhones?: ReadonlySet<string> | undefined
}): ReactNode {
  const rows: DetailRow[] = [
    ...(emails ?? [])
      .filter((email) => !excludeEmails?.has(email.email.trim().toLowerCase()))
      .map((email) => ({
        id: `email:${email.id}`,
        title: <CopyChip value={email.email} />,
        subtitle: email.label,
        meta: compact([email.isPrimary ? 'primary' : null, email.sourceId], ' · '),
      })),
    ...(phones ?? [])
      .filter((phone) => !excludePhones?.has(phone.phone.trim()))
      .map((phone) => ({
        id: `phone:${phone.id}`,
        title: <CopyChip value={phone.phone} />,
        subtitle: phone.label,
        meta: compact([phone.isPrimary ? 'primary' : null, phone.sourceId], ' · '),
      })),
  ]
  return <DetailRows title="Other contact methods" rows={rows} />
}

export function PersonAffiliationsSection({
  affiliations,
  onOpenOrganization,
}: {
  affiliations?: PersonAffiliation[] | undefined
  onOpenOrganization?: ((organizationId: string) => void) | undefined
}): ReactNode {
  const rows =
    affiliations?.map((affiliation) => {
      const labelText =
        compact([affiliation.title, affiliation.organizationName], ' at ') ??
        affiliation.organizationName ??
        affiliation.title ??
        '(untitled role)'
      const title: ReactNode =
        onOpenOrganization && affiliation.organizationId ? (
          <button
            type="button"
            onClick={() => onOpenOrganization(affiliation.organizationId)}
            className="truncate text-left text-sm text-foreground underline-offset-2 hover:text-primary hover:underline"
          >
            {labelText}
          </button>
        ) : (
          labelText
        )
      const roleMeta = compact([affiliation.roleFamily, affiliation.seniority], ' · ')
      return {
        id: affiliation.id,
        title,
        subtitle: compact([affiliation.department, affiliation.role], ' · '),
        meta: compact([trimDate(affiliation.startedOn), trimDate(affiliation.endedOn)], ' → '),
        body: (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap gap-1.5">
              {affiliation.isCurrent ? <Badge tone="accent">Current</Badge> : null}
              {affiliation.isPrimary ? <Badge>Primary</Badge> : null}
              {roleMeta ? <span className={metaText}>{roleMeta}</span> : null}
            </div>
            {affiliation.notes ? (
              <p className="whitespace-pre-wrap text-sm leading-5 text-foreground">
                {affiliation.notes}
              </p>
            ) : null}
            {affiliation.evidenceRefId ? (
              <p className={metaText}>Evidence {affiliation.evidenceRefId}</p>
            ) : null}
          </div>
        ),
      }
    }) ?? []
  return <DetailRows title="Affiliations" rows={rows} />
}

export function ImportantDatesSection({ value }: { value: string | null }): ReactNode {
  const items = jsonItems(value)
  if (items.length === 0) return null
  return (
    <Section title="Important dates">
      <ul className="grid gap-1 text-sm text-foreground">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </Section>
  )
}

function LabeledBlock({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <div>
      <p className={sectionLabel}>{label}</p>
      <div className="mt-1">{children}</div>
    </div>
  )
}

function MetadataDetails({ summary, content }: { summary: string; content: string }): ReactNode {
  return (
    <details className="text-sm">
      <summary className="cursor-default text-muted-foreground">{summary}</summary>
      <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-secondary p-2 font-mono text-[11px] leading-4 text-muted-foreground">
        {content}
      </pre>
    </details>
  )
}

export function OrganizationProfilesSection({
  profiles,
}: {
  profiles?: OrganizationProfile[] | undefined
}): ReactNode {
  const latest = profiles?.[0]
  if (!profiles || !latest) return null
  const older = profiles.slice(1)
  const sourceUrls = jsonItems(latest.sourceUrlsJson)
  return (
    <Section title="Research profile">
      <div className="flex flex-col gap-3 border-y border-border/70 py-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-sm text-foreground">
              {latest.canonicalName ?? latest.oneLineDescription ?? 'Organization profile'}
            </p>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {latest.category ? <Badge>{latest.category}</Badge> : null}
              {latest.model ? <span className={metaText}>{latest.model}</span> : null}
              {older.length > 0 ? <span className={metaText}>{older.length} older</span> : null}
            </div>
          </div>
          {latest.researchedAt ? (
            <div className={cn('shrink-0 pt-0.5', metaText)}>{trimDate(latest.researchedAt)}</div>
          ) : null}
        </div>
        {latest.oneLineDescription ? (
          <p className="text-sm leading-5 text-foreground">{latest.oneLineDescription}</p>
        ) : null}
        {latest.whyItMatters ? (
          <LabeledBlock label="Why it matters">
            <p className="text-sm leading-5 text-foreground">{latest.whyItMatters}</p>
          </LabeledBlock>
        ) : null}
        {latest.website ? (
          <LabeledBlock label="Website">
            <div className="text-sm"><ExternalAnchor href={latest.website}>{latest.website}</ExternalAnchor></div>
          </LabeledBlock>
        ) : null}
        {latest.offeringsJson ? (
          <LabeledBlock label="Offerings"><JsonList value={latest.offeringsJson} /></LabeledBlock>
        ) : null}
        {latest.notablePeopleJson ? (
          <LabeledBlock label="Notable people"><JsonList value={latest.notablePeopleJson} /></LabeledBlock>
        ) : null}
        {latest.suggestedTagsJson ? (
          <LabeledBlock label="Suggested tags">
            <div className="flex flex-wrap gap-1.5">
              {jsonItems(latest.suggestedTagsJson).map((tag) => <Badge key={tag}>{tag}</Badge>)}
            </div>
          </LabeledBlock>
        ) : null}
        {latest.reviewFlagsJson ? (
          <LabeledBlock label="Review flags"><JsonList value={latest.reviewFlagsJson} /></LabeledBlock>
        ) : null}
        {sourceUrls.length > 0 ? (
          <LabeledBlock label="Sources">
            <ul className="flex flex-col gap-1 text-sm">
              {sourceUrls.map((url) => <li key={url}><ExternalAnchor href={url}>{url}</ExternalAnchor></li>)}
            </ul>
          </LabeledBlock>
        ) : null}
        {latest.promptFingerprint ? <p className={metaText}>Prompt {latest.promptFingerprint}</p> : null}
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          <span className={metaText}>Profile created {trimDate(latest.createdAt)}</span>
          <span className={metaText}>Updated {trimDate(latest.updatedAt)}</span>
        </div>
        {older.length > 0 ? (
          <LabeledBlock label="Older profiles">
            <ul className="divide-y divide-border/70 border-y border-border/70">
              {older.map((profile) => (
                <li key={profile.id} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0 truncate text-sm text-foreground">
                    {profile.canonicalName ?? profile.oneLineDescription ?? 'Organization profile'}
                  </span>
                  <span className={cn('shrink-0', metaText)}>
                    {trimDate(profile.researchedAt) ?? trimDate(profile.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          </LabeledBlock>
        ) : null}
        {latest.rawEnrichmentJson ? (
          <MetadataDetails summary="Raw enrichment" content={latest.rawEnrichmentJson} />
        ) : null}
      </div>
    </Section>
  )
}

export function SourceTrailSection({
  identities,
  provenance,
}: {
  identities?: ExternalIdentitySummary[] | undefined
  provenance?: RecordProvenanceSummary[] | undefined
}): ReactNode {
  const rows: DetailRow[] = [
    ...(provenance ?? []).map((item) => ({
      id: `provenance:${item.id}`,
      title: compact([item.provenanceKind, item.sourceName ?? item.sourceSlug], ' from ') ?? item.provenanceKind,
      subtitle: compact([item.externalKind, item.externalId], ' '),
      meta: trimDate(item.importedAt) ?? trimDate(item.createdAt),
      body: (
        <div className="flex flex-col gap-1">
          {item.originalUrl ? <ExternalAnchor href={item.originalUrl}>{item.originalUrl}</ExternalAnchor> : null}
          {item.externalUrl ? <ExternalAnchor href={item.externalUrl}>{item.externalUrl}</ExternalAnchor> : null}
          {item.originalPath ? <span className={metaText}>{item.originalPath}</span> : null}
          {item.model ? <span className={metaText}>{item.model}</span> : null}
          {item.promptFingerprint ? <span className={metaText}>Prompt {item.promptFingerprint}</span> : null}
          {item.metadataJson ? <MetadataDetails summary="Metadata" content={item.metadataJson} /> : null}
        </div>
      ),
    })),
    ...(identities ?? []).map((identity) => ({
      id: `identity:${identity.id}`,
      title: compact([identity.kind, identity.sourceName ?? identity.sourceSlug], ' from ') ?? identity.kind,
      subtitle: identity.externalId,
      meta: trimDate(identity.createdAt),
      body: (
        <div className="flex flex-col gap-1">
          {identity.url ? <ExternalAnchor href={identity.url}>{identity.url}</ExternalAnchor> : null}
          {identity.metadataJson ? <MetadataDetails summary="Metadata" content={identity.metadataJson} /> : null}
        </div>
      ),
    })),
  ]
  return <DetailRows title="Sources" rows={rows} />
}
