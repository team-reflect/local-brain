import type { ReactNode } from 'react'
import type { LinkedRecord } from '@local-brain/core'
import { routeForRecord } from '../routing/route'
import { useRouter } from '../routing/router'
import { Section } from './section'

/** Trim ISO timestamps used as subtitles down to a calm date. */
function hint(subtitle: string | null): string | null {
  if (!subtitle) return null
  return /^\d{4}-\d{2}-\d{2}T/.test(subtitle) ? subtitle.slice(0, 10) : subtitle
}

/**
 * A linked-record section: a titled list of navigable references to related
 * records. Renders nothing when empty so detail pages can list every relation
 * without leaving blank sections behind.
 *
 * When `onUnlink` is supplied, each row gains an Unlink control so the user can
 * sever a wrong link in place (Plan 05b correction flow). The record itself is
 * never deleted — only the link.
 */
export function LinkedRecords({
  title,
  records,
  onUnlink,
  onOpenRecord,
}: {
  title: string
  records: LinkedRecord[]
  onUnlink?: (record: LinkedRecord) => void
  onOpenRecord?: (record: LinkedRecord) => void
}): ReactNode {
  const { navigate } = useRouter()
  if (records.length === 0) return null

  return (
    <Section title={title}>
      <ul className="flex flex-col gap-0.5">
        {records.map((record) => {
          const route = routeForRecord(record.kind, record.id)
          const subtitle = hint(record.subtitle)
          const canOpen = onOpenRecord !== undefined || route !== null
          return (
            <li key={`${record.kind}:${record.id}`} className="group flex min-w-0 items-center gap-1">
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
                <span className="min-w-0 flex-1 truncate text-foreground">{record.title}</span>
                {subtitle ? (
                  <span className="tabular-nums shrink-0 font-mono text-[11px] text-muted-foreground">
                    {subtitle}
                  </span>
                ) : null}
              </button>
              {onUnlink ? (
                <button
                  type="button"
                  aria-label={`Unlink ${record.title}`}
                  title="Unlink"
                  onClick={() => onUnlink(record)}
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
