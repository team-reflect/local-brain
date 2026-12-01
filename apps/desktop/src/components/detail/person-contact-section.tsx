import type { ReactNode } from 'react'
import type { PersonEmail, PersonPhone } from '@local-brain/core'
import { compactText, normalizePhoneKey } from '../../lib/record-format'
import { CopyChip } from '../detail-fields'
import { DetailRows, type DetailRow } from './detail-rows'

/** Secondary emails and phones section for Person dossiers, deduplicated against primary contacts. */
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
  const normalizedExcludedPhones = excludePhones
    ? new Set(Array.from(excludePhones, (value) => normalizePhoneKey(value)))
    : undefined

  const rows: DetailRow[] = [
    ...(emails ?? [])
      .filter((email) => !excludeEmails?.has(email.email.trim().toLowerCase()))
      .map((email) => ({
        id: `email:${email.id}`,
        title: <CopyChip value={email.email} />,
        subtitle: email.label,
        meta: compactText([email.isPrimary ? 'primary' : null, email.sourceId], ' · '),
      })),
    ...(phones ?? [])
      .filter((phone) => !normalizedExcludedPhones?.has(normalizePhoneKey(phone.phone)))
      .map((phone) => ({
        id: `phone:${phone.id}`,
        title: <CopyChip value={phone.phone} />,
        subtitle: phone.label,
        meta: compactText([phone.isPrimary ? 'primary' : null, phone.sourceId], ' · '),
      })),
  ]
  return <DetailRows title="Other contact methods" rows={rows} />
}
