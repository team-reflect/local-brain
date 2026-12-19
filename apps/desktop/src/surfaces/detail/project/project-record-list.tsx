import type { ReactNode } from 'react'
import { ChevronRight, FileText } from 'lucide-react'
import { localDateString, type LinkedRecord } from '@local-brain/core'
import { InitialsAvatar } from '../../../components/detail-fields'
import { OrganizationAvatar } from '../../../components/organization-avatar'
import { InteractionChannelIcon } from '../../../components/interaction-channel-icon'
import { addDaysToIsoDate, formatShortCalendarDate } from '../../../lib/date-format'
import { ProjectUnlinkButton } from './project-unlink-button'

function activityDate(value: string, today: string): string {
  const time = Date.parse(value)
  const day =
    value.includes('T') && Number.isFinite(time) ? localDateString(new Date(time)) : value.slice(0, 10)
  if (day === today) return 'Today'
  if (day === addDaysToIsoDate(today, -1)) return 'Yesterday'
  return formatShortCalendarDate(day, today)
}

function recordIcon(record: LinkedRecord): ReactNode {
  if (record.kind === 'person')
    return <InitialsAvatar name={record.title} filled className="size-8 text-[11px]" />
  if (record.kind === 'organization') return <OrganizationAvatar name={record.title} />
  return (
    <span className="grid size-[30px] shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground">
      {record.kind === 'interaction' ? (
        <InteractionChannelIcon kind={record.interactionKind ?? ''} />
      ) : (
        <FileText aria-hidden size={15} />
      )}
    </span>
  )
}

/** A shared list for linked activity, contacts, organizations and documents. */
export function ProjectRecordList({
  title,
  records,
  onOpen,
  onUnlink,
  today,
}: {
  title: string
  records: readonly LinkedRecord[]
  onOpen: (id: string) => void
  onUnlink: (record: LinkedRecord) => void
  today: string
}): ReactNode {
  if (!records.length) return null
  return (
    <section aria-label={title}>
      <h2 className="mb-1 text-[19px] leading-[30px] font-semibold tracking-tight in-[aside]:text-lg">
        {title}
      </h2>
      <ul>
        {records.map((record) => (
          <li
            key={record.id}
            className="group relative flex items-center before:absolute before:inset-x-0 before:top-0 before:left-[42px] before:h-[var(--hairline)] before:bg-border/75 first:before:hidden"
          >
            <button
              type="button"
              onClick={() => onOpen(record.id)}
              title={[record.title, record.subtitle].filter(Boolean).join(' · ')}
              className="flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg text-left text-[14.5px] tracking-[-.01em] hover:text-primary"
            >
              {recordIcon(record)}
              <span className="flex min-w-0 flex-1 items-center justify-between gap-2 group-hover:pr-6 group-focus-within:pr-6">
                <span className="truncate">{record.title}</span>
                {record.kind === 'person' && record.subtitle ? (
                  <span className="max-w-[46%] truncate text-[12.5px] text-muted-foreground">
                    {record.subtitle}
                  </span>
                ) : null}
                {record.kind === 'interaction' && record.subtitle ? (
                  <time
                    dateTime={record.subtitle}
                    className="shrink-0 text-[12.5px] text-muted-foreground"
                  >
                    {activityDate(record.subtitle, today)}
                  </time>
                ) : null}
              </span>
              <ChevronRight aria-hidden size={15} className="shrink-0 text-muted-foreground" />
            </button>
            <ProjectUnlinkButton record={record} onUnlink={onUnlink} />
          </li>
        ))}
      </ul>
    </section>
  )
}
