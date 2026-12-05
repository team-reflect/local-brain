import type { ReactNode } from 'react'
import { sanitizeSnippet } from '@local-brain/core'
import { Badge } from '../../components/badge'
import {
  DetailLink,
  DetailNote,
  DossierTasksSection,
  OrganizationProfilesSection,
  SourceTrailSection,
  WarmIntroPathsSection,
} from '../../components/detail'
import { CopyChip, DetailFields, InitialsAvatar } from '../../components/detail-fields'
import { DetailPage } from '../../components/detail-page'
import { openLinkedRecord, useInspector } from '../../components/inspector-sheet'
import { LinkedRecords } from '../../components/linked-records'
import {
  useExternalIdentities,
  useOrganization,
  useOrganizationLinks,
  useOrganizationProfiles,
  useRecordProvenance,
  useUnlinkFrom,
} from '../../lib/queries'
import { filterPastLinkedInteractions } from '../../lib/record-format'
import { sectionLabel } from '../../lib/ui'
import { useRouter } from '../../routing/router'

function fullHeadquarters({
  hqCity,
  hqRegion,
  hqCountry,
}: {
  hqCity: string | null
  hqRegion: string | null
  hqCountry: string | null
}): string | null {
  const value = [hqCity, hqRegion, hqCountry].filter(Boolean).join(', ')
  return value || null
}

export function OrganizationDetail({ id }: { id: string }): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const organization = useOrganization(id)
  const links = useOrganizationLinks(id)
  const profiles = useOrganizationProfiles(id)
  const identities = useExternalIdentities('organization', id)
  const provenance = useRecordProvenance('organization', id)
  const onUnlink = useUnlinkFrom({ kind: 'organization', id })

  return (
    <DetailPage query={organization} notFoundTitle="Organization not found">
      {(o) => {
        const pastInteractions = links.data
          ? filterPastLinkedInteractions(links.data.interactions)
          : []
        const summaryText = o.summary ? sanitizeSnippet(o.summary) : null

        return (
          <>
            {/* Smart Organization Hero Header */}
            <header className="flex flex-col gap-3 border-b border-border pb-4">
              <div className="flex items-start gap-3.5">
                <InitialsAvatar name={o.name} size="lg" className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className={sectionLabel}>{o.kind ?? 'Organization'}</p>
                    {o.industry ? <Badge>{o.industry}</Badge> : null}
                    {o.archivedAt ? <Badge>Archived</Badge> : null}
                  </div>
                  <h1 className="mt-0.5 text-xl font-semibold tracking-tight text-balance text-foreground [overflow-wrap:anywhere]">
                    {o.name}
                  </h1>
                  {o.headline ? (
                    <p className="mt-0.5 text-sm leading-snug text-muted-foreground">
                      {o.headline}
                    </p>
                  ) : null}
                </div>
              </div>

              {o.domain || o.website ? (
                <div className="flex flex-wrap items-center gap-2">
                  {o.domain ? <CopyChip value={o.domain} /> : null}
                  {o.website && o.website !== o.domain ? (
                    <span className="inline-flex items-center rounded-md border border-border/80 bg-secondary/60 px-2 py-0.5 text-xs">
                      <DetailLink href={o.website} />
                    </span>
                  ) : null}
                </div>
              ) : null}
            </header>

            {summaryText ? (
              <p className="lb-prose text-sm leading-relaxed text-foreground">{summaryText}</p>
            ) : null}

            <WarmIntroPathsSection
              target={{ kind: 'organization', id }}
              limit={6}
              onOpenPerson={(personId) => openInspector({ kind: 'person', id: personId })}
            />

            {/* Actionable context immediately above the fold */}
            {links.data ? (
              <>
                <DossierTasksSection
                  key={id}
                  tasks={links.data.tasks}
                  onUnlink={onUnlink}
                  onOpenTask={(task) => openInspector({ kind: 'task', id: task.id })}
                />
                <LinkedRecords
                  title="People"
                  records={links.data.people}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Recent interactions"
                  records={pastInteractions}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Projects"
                  records={links.data.projects}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Documents"
                  records={links.data.documents}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
              </>
            ) : null}

            {/* Populated details only; empty attributes tucked cleanly behind disclosure */}
            <DetailFields
              hideEmpty
              fields={[
                { label: 'Website', value: <DetailLink href={o.website} /> },
                { label: 'Location', value: o.location },
                { label: 'Headquarters', value: fullHeadquarters(o) },
                { label: 'Archived', value: o.archivedAt?.slice(0, 10) ?? null },
              ]}
            />

            <DetailNote title="Notes">{o.notes}</DetailNote>
            <OrganizationProfilesSection profiles={profiles.data} />
            <SourceTrailSection identities={identities.data} provenance={provenance.data} />
          </>
        )
      }}
    </DetailPage>
  )
}
