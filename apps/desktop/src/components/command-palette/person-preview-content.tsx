import { useMemo, type ReactNode } from 'react'
import { Mail, Phone } from 'lucide-react'
import type { RecordPreview } from '@local-brain/core'
import { formatShortDate } from '../../lib/date-format'
import { normalizePhoneKey } from '../../lib/record-format'
import { usePersonEmails, usePersonPhones } from '../../lib/queries'
import { CopyChip, InitialsAvatar } from '../detail-fields'
import { StrengthMeter } from '../detail/strength-meter'
import { LinkedChips } from './linked-chips'

/** Rich person preview for the Spotlight right-hand pane with 1-click contact copy chips. */
export function PersonPreviewContent({
  preview,
}: {
  preview: Extract<RecordPreview, { kind: 'person' }>
}): ReactNode {
  const { record, links } = preview
  const emailsQuery = usePersonEmails(record.id)
  const phonesQuery = usePersonPhones(record.id)
  const lastSeen = formatShortDate(record.lastSeenAt) || null
  const location =
    record.location ?? ([record.city, record.country].filter(Boolean).join(', ') || null)

  const emails = useMemo(() => {
    const seen = new Set<string>()
    return [record.primaryEmail, ...(emailsQuery.data ?? []).map((r) => r.email)]
      .filter((v): v is string => Boolean(v?.trim()))
      .filter((v) => {
        const key = v.trim().toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, 2)
  }, [emailsQuery.data, record.primaryEmail])

  const phones = useMemo(() => {
    const seen = new Set<string>()
    return [record.primaryPhone, ...(phonesQuery.data ?? []).map((r) => r.phone)]
      .filter((v): v is string => Boolean(v?.trim()))
      .filter((v) => {
        const key = normalizePhoneKey(v)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, 2)
  }, [phonesQuery.data, record.primaryPhone])

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <InitialsAvatar name={record.fullName} size="lg" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-foreground">{record.fullName}</h3>
          {preview.subtitle ? (
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{preview.subtitle}</p>
          ) : null}
        </div>
      </div>

      {emails.length > 0 || phones.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {emails.map((email) => (
            <div key={email} className="flex items-center gap-1.5">
              <Mail aria-hidden className="size-3 shrink-0 text-muted-foreground" />
              <CopyChip value={email} />
            </div>
          ))}
          {phones.map((phone) => (
            <div key={phone} className="flex items-center gap-1.5">
              <Phone aria-hidden className="size-3 shrink-0 text-muted-foreground" />
              <CopyChip value={phone} />
            </div>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        {lastSeen ? (
          <span className="tabular-nums">
            Last seen <strong className="font-medium text-foreground">{lastSeen}</strong>
          </span>
        ) : null}
        {record.relationshipStrength !== null && record.relationshipStrength > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span>Strength</span>
            <StrengthMeter strength={record.relationshipStrength} />
          </span>
        ) : null}
        {location ? <span className="truncate">{location}</span> : null}
      </div>

      {preview.summary ? <p className="text-xs leading-5 text-foreground/90">{preview.summary}</p> : null}
      <LinkedChips
        labels={[
          ...links.organizations.slice(0, 2).map((o) => o.title),
          ...links.projects.slice(0, 3).map((p) => p.title),
        ]}
      />
    </div>
  )
}
