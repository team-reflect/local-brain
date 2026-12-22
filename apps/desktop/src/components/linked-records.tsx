import type { ReactNode } from 'react'
import type { LinkedRecord } from '@local-brain/core'
import { routeForRecord } from '../routing/route'
import { useRouter } from '../routing/router'
import { Building2, ChevronRight, FileText, Folder, MessagesSquare } from 'lucide-react'
import { formatLastSeen, localCalendarDay } from '../lib/date-format'
import { Alert } from './alert'
import { InitialsAvatar } from './detail-fields'
import { Section } from './section'
import { useUnlinkFeedback, type UnlinkHandler } from './use-unlink-feedback'

/** Trim ISO timestamps used as subtitles down to a calm date. */
function hint(subtitle: string | null): string | null {
  if (!subtitle) return null
  return /^\d{4}-\d{2}-\d{2}T/.test(subtitle) ? localCalendarDay(subtitle) : subtitle
}

/**
 * A linked-record section: a titled list of navigable references to related
 * records. Renders nothing when empty so detail pages can list every relation
 * without leaving blank sections behind.
 *
 * When `onUnlink` is supplied, each row gains an Unlink control so the user can
 * sever a wrong link in place (Plan 05b correction flow). The record itself is
 * never deleted — only the link. A failed unlink is reported above the list.
 */
export function LinkedRecords({
  title,
  profile = false,
  records,
  onUnlink,
  onOpenRecord,
}: {
  title: string
  profile?: boolean
  records: LinkedRecord[]
  onUnlink?: UnlinkHandler
  onOpenRecord?: (record: LinkedRecord) => void
}): ReactNode {
  const { navigate } = useRouter()
  const { unlink, error } = useUnlinkFeedback(onUnlink)
  if (records.length === 0) return null

  return (
    <Section title={title}>
      {error ? <Alert variant="error">{error}</Alert> : null}
      <ul className="flex flex-col gap-0.5">
        {records.map((record) => {
          const route = routeForRecord(record.kind, record.id)
          const subtitle = profile && record.kind === 'interaction'
            ? formatLastSeen(record.subtitle) ?? hint(record.subtitle)
            : hint(record.subtitle)
          const Icon = record.kind === 'project' ? Folder
            : record.kind === 'organization' ? Building2
            : record.kind === 'interaction' ? MessagesSquare : FileText
          const canOpen = onOpenRecord !== undefined || route !== null
          return (
            <li key={record.affiliationId ?? `${record.kind}:${record.id}`} className="lb-linked-row group flex min-w-0 items-center gap-1">
              <button
                type="button"
                disabled={!canOpen}
                onClick={
                  canOpen
                    ? () => {
                        if (onOpenRecord) {
                          onOpenRecord(record)
                          return
                        }
                        if (route) navigate(route)
                      }
                    : undefined
                }
                className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-sm enabled:hover:bg-secondary/60 disabled:cursor-default"
              >
                {profile ? record.kind === 'person' ? (
                  <InitialsAvatar filled name={record.title} className="size-[30px] text-[11px]" />
                ) : (
                  <span className="grid size-[30px] shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground">
                    <Icon aria-hidden size={16} />
                  </span>
                ) : null}
                <span className="min-w-0 flex-1 truncate text-foreground">{record.title}</span>
                {subtitle ? (
                  <span title={record.subtitle ?? undefined} className="max-w-[40%] truncate tabular-nums font-mono text-[11px] text-muted-foreground">
                    {subtitle}
                  </span>
                ) : null}
                {profile && canOpen ? <ChevronRight aria-hidden size={15} className="shrink-0 text-muted-foreground" /> : null}
              </button>
              {unlink ? (
                <button
                  type="button"
                  aria-label={`Unlink ${record.title}`}
                  title="Unlink"
                  onClick={() => unlink(record)}
                  className="shrink-0 rounded-md px-2 py-1 text-[11px] text-muted-foreground opacity-0 hover:text-destructive focus:opacity-100 group-hover:opacity-100"
                >
                  Unlink
                </button>
              ) : null}
            </li>
          )
        })}
      </ul>
    </Section>
  )
}
