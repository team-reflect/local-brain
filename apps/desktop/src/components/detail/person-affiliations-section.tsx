import type { ReactNode } from 'react'
import type { PersonAffiliation } from '@local-brain/core'
import { trimIsoDate } from '../../lib/date-format'
import { compactText } from '../../lib/record-format'
import { metaText } from '../../lib/ui'
import { Badge } from '../badge'
import { DetailRows } from './detail-rows'

/** Role and organization history section for Person dossiers. */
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
        compactText([affiliation.title, affiliation.organizationName], ' at ') ??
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
      const roleMeta = compactText([affiliation.roleFamily, affiliation.seniority], ' · ')
      return {
        id: affiliation.id,
        title,
        subtitle: compactText([affiliation.department, affiliation.role], ' · '),
        meta: compactText([trimIsoDate(affiliation.startedOn), trimIsoDate(affiliation.endedOn)], ' → '),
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
