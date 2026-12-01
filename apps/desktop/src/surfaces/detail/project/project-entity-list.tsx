import type { ReactNode } from 'react'
import { Building2 } from 'lucide-react'
import type { LinkedRecord } from '@local-brain/core'
import { InitialsAvatar } from '../../../components/detail-fields'
import { ProjectUnlinkButton } from './project-section-card'

/** People or Organizations list inside Project Detail's context rail. */
export function ProjectEntityList({
  label,
  kind,
  records,
  onOpen,
  onUnlink,
}: {
  label: string
  kind: 'person' | 'organization'
  records: readonly LinkedRecord[]
  onOpen: (id: string) => void
  onUnlink: (record: LinkedRecord) => void
}): ReactNode {
  return (
    <ul aria-label={label} className="flex flex-col gap-0.5 py-1">
      {records.map((record) => (
        <li
          key={record.id}
          className="group flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-secondary/60"
        >
          <button
            type="button"
            onClick={() => onOpen(record.id)}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
          >
            <InitialsAvatar name={record.title} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <span className="truncate">{record.title}</span>
                {kind === 'organization' ? (
                  <Building2 aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                ) : null}
              </span>
              {record.subtitle ? (
                <span className="block truncate text-[11px] text-muted-foreground">
                  {record.subtitle}
                </span>
              ) : null}
            </span>
          </button>
          <ProjectUnlinkButton record={record} onUnlink={onUnlink} />
        </li>
      ))}
    </ul>
  )
}
