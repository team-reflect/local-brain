import { useMemo, type ReactNode } from 'react'
import { CheckSquare, CornerDownLeft, Paperclip } from 'lucide-react'
import { sanitizeSnippet, type RecordPreview } from '@local-brain/core'
import { formatShortDate, isoDatePrefix } from '../../lib/date-format'
import { getProjectColor } from '../../lib/project-colors'
import { useRecordPreview } from '../../lib/queries'
import { formatByteSize } from '../../lib/record-format'
import { cn } from '../../lib/utils'
import { Button } from '../button'
import { CopyChip, InitialsAvatar } from '../detail-fields'
import { LinkedChips } from './linked-chips'
import {
  buildPreviewCopyText,
  formatSubtitleToken,
  iconForHit,
  isPreviewKind,
  KIND_LABEL,
  type PaletteRecordItem,
} from './palette-filters'
import { PersonPreviewContent } from './person-preview-content'

function PreviewFallback({
  item,
  loading,
}: {
  item: PaletteRecordItem
  loading: boolean
}): ReactNode {
  const Icon = iconForHit(item.hit.kind, item.hit.subtitle)
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Icon aria-hidden className="size-3.5" />
        <span>{item.meta ?? KIND_LABEL[item.hit.kind] ?? item.hit.kind}</span>
      </div>
      <h3 className="text-sm font-semibold leading-snug text-foreground">{item.label}</h3>
      {item.snippet ? (
        <p className="text-xs leading-5 text-muted-foreground">
          {item.snippet.replace(/\[([^\]]+)\]/g, '$1')}
        </p>
      ) : loading ? (
        <p className="text-xs text-muted-foreground">Loading preview…</p>
      ) : null}
    </div>
  )
}

function PreviewBody({ preview }: { preview: RecordPreview }): ReactNode {
  if (preview.kind === 'person') return <PersonPreviewContent preview={preview} />

  if (preview.kind === 'organization') {
    const { record, links } = preview
    const location =
      record.location ?? ([record.hqCity, record.hqCountry].filter(Boolean).join(', ') || null)
    return (
      <div className="flex flex-col gap-3.5">
        <div className="flex items-start gap-3">
          <InitialsAvatar name={record.name} size="lg" />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-foreground">{record.name}</h3>
            {preview.subtitle ? (
              <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{preview.subtitle}</p>
            ) : null}
          </div>
        </div>
        {record.domain ? <CopyChip value={record.domain} /> : null}
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          {record.industry ? <span>{record.industry}</span> : null}
          {location ? <span>{location}</span> : null}
          {links.people.length > 0 ? (
            <span className="tabular-nums">
              <strong className="font-medium text-foreground">{links.people.length}</strong> people
            </span>
          ) : null}
        </div>
        {preview.summary ? (
          <p className="text-xs leading-5 text-foreground/85">{preview.summary}</p>
        ) : null}
      </div>
    )
  }

  if (preview.kind === 'project') {
    const { record, links } = preview
    const targetDate = formatShortDate(isoDatePrefix(record.targetDate) ?? record.targetDate) || null
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <span
            aria-hidden
            className={cn('size-2.5 shrink-0 rounded-full', getProjectColor(record.name).dot)}
          />
          <h3 className="truncate text-sm font-semibold text-foreground">{record.name}</h3>
          <span className="rounded-md bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {formatSubtitleToken(record.status)}
          </span>
        </div>
        <div className="tabular-nums flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span>
            <strong className="font-medium text-foreground">{links.tasks.length}</strong> tasks
          </span>
          <span>
            <strong className="font-medium text-foreground">{links.people.length}</strong> people
          </span>
          {targetDate ? <span>Target {targetDate}</span> : null}
        </div>
        {preview.summary ? (
          <p className="text-xs leading-5 text-foreground/85">{preview.summary}</p>
        ) : null}
      </div>
    )
  }

  if (preview.kind === 'task') {
    const { record, links } = preview
    const project = links.projects[0]
    const projectColor = project ? getProjectColor(project.title) : null
    const dueDate = formatShortDate(isoDatePrefix(record.dueAt ?? record.scheduledFor)) || null
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 font-medium text-foreground">
            <CheckSquare aria-hidden className="size-3 text-muted-foreground" />
            <span>{formatSubtitleToken(record.status)}</span>
          </span>
          {project && projectColor ? (
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 font-medium',
                projectColor.badge,
              )}
            >
              <span aria-hidden className={cn('size-1.5 rounded-full', projectColor.dot)} />
              <span>{project.title}</span>
            </span>
          ) : null}
          {record.priority !== null ? (
            <span className="rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              P{record.priority}
            </span>
          ) : null}
        </div>
        <h3 className="text-sm font-semibold leading-snug text-foreground">{record.title}</h3>
        {dueDate ? (
          <p className="tabular-nums text-xs text-muted-foreground">
            Due <strong className="font-medium text-foreground">{dueDate}</strong>
          </p>
        ) : null}
        {preview.summary ? (
          <p className="text-xs leading-5 text-foreground/85">{preview.summary}</p>
        ) : null}
        <LinkedChips
          labels={[
            ...links.people.slice(0, 3).map((p) => p.title),
            ...links.documents.slice(0, 2).map((d) => d.title),
          ]}
        />
      </div>
    )
  }

  if (preview.kind === 'asset') {
    const { asset, linkedRecords } = preview.record
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Paperclip aria-hidden className="size-3.5" />
          <span>{asset.mimeType ?? asset.kind}</span>
          <span className="tabular-nums font-mono">{formatByteSize(asset.byteSize)}</span>
        </div>
        <h3 className="text-sm font-semibold break-all text-foreground">{preview.title}</h3>
        {preview.summary ? (
          <p className="text-xs leading-5 text-muted-foreground">{preview.summary}</p>
        ) : null}
        <LinkedChips labels={linkedRecords.slice(0, 4).map((l) => l.title)} />
      </div>
    )
  }

  const isInteraction = preview.kind === 'interaction'
  const badgeLabel = formatSubtitleToken(
    preview.record.kind ?? (isInteraction ? 'Interaction' : 'Document'),
  )
  const Icon = iconForHit(preview.kind, preview.record.kind)
  const dateLabel =
    formatShortDate(
      isInteraction
        ? (preview.record.occurredAt ?? preview.date)
        : (preview.record.occurredAt ?? preview.record.authoredAt ?? preview.record.updatedAt),
    ) || null
  const bodyPreview =
    sanitizeSnippet(preview.record.summary || preview.record.bodyText, { maxLength: 420 }) ||
    preview.summary
  const linkedLabels = isInteraction
    ? [
        ...preview.links.projects.slice(0, 3).map((p) => p.title),
        ...preview.links.tasks.slice(0, 2).map((t) => t.title),
      ]
    : [
        ...preview.links.people.slice(0, 3).map((p) => p.title),
        ...preview.links.projects.slice(0, 3).map((p) => p.title),
      ]

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 font-medium text-foreground">
          <Icon aria-hidden className="size-3" />
          <span>{badgeLabel}</span>
        </span>
        {dateLabel ? <span className="tabular-nums font-mono">{dateLabel}</span> : null}
        {isInteraction && preview.record.location ? (
          <span className="truncate">{preview.record.location}</span>
        ) : null}
      </div>
      <h3 className="text-sm font-semibold leading-snug text-foreground">{preview.title}</h3>
      {isInteraction && preview.participants.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {preview.participants.slice(0, 4).map((p) => (
            <span
              key={p.id}
              className="rounded-full bg-secondary/70 px-2 py-0.5 text-[11px] text-foreground"
            >
              {p.fullName}
            </span>
          ))}
          {preview.participants.length > 4 ? (
            <span className="text-[11px] text-muted-foreground">
              +{preview.participants.length - 4}
            </span>
          ) : null}
        </div>
      ) : null}
      {bodyPreview ? <p className="text-xs leading-5 text-foreground/85">{bodyPreview}</p> : null}
      <LinkedChips labels={linkedLabels} />
    </div>
  )
}

/** Right-hand Spotlight card that fetches and displays a live record preview. */
export function RecordPreviewCard({ item }: { item: PaletteRecordItem }): ReactNode {
  const previewKind = isPreviewKind(item.hit.kind) ? item.hit.kind : null
  const previewQuery = useRecordPreview(previewKind, previewKind ? item.hit.id : null)
  const preview = previewQuery.data ?? null
  const copyPayload = useMemo(() => buildPreviewCopyText(item, preview), [item, preview])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        {preview ? (
          <PreviewBody preview={preview} />
        ) : (
          <PreviewFallback item={item} loading={previewQuery.isPending} />
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/70 px-4 py-2.5">
        <CopyChip value={copyPayload.text} label={copyPayload.label} className="py-1" />
        <Button variant="primary" size="sm" onClick={item.run}>
          <span>Open</span>
          <CornerDownLeft aria-hidden className="size-3" />
        </Button>
      </div>
    </div>
  )
}
