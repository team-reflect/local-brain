import { useMemo, type ReactNode } from 'react'
import { Globe } from 'lucide-react'
import { sanitizeSnippet, type LinkedRecord } from '@local-brain/core'
import { Badge } from '../../components/badge'
import {
  DetailLink,
  DetailNote,
  DossierTasksSection,
  OrganizationProfilesSection,
  SourceTrailSection,
  WarmIntroPathsSection,
} from '../../components/detail'
import { CopyChip, DetailFields } from '../../components/detail-fields'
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
import { OrganizationAvatar } from '../../components/organization-avatar'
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
  const people = useMemo(() => {
    // Several affiliations may connect the same person to this organization.
    const records = new Map<string, LinkedRecord>()
    for (const person of links.data?.people ?? []) {
      const previous = records.get(person.id)
      if (!previous) records.set(person.id, person)
      else if (person.subtitle && previous.subtitle !== person.subtitle) {
        records.set(person.id, {
          ...person,
          subtitle: [previous.subtitle, person.subtitle].filter(Boolean).join(' · '),
        })
      }
    }
    return Array.from(records.values())
  }, [links.data?.people])
  const profiles = useOrganizationProfiles(id)
  const identities = useExternalIdentities('organization', id)
  const provenance = useRecordProvenance('organization', id)
  const onUnlink = useUnlinkFrom({ kind: 'organization', id })

  return (
    <DetailPage
      className="lb-dossier mx-auto flex max-w-2xl flex-col gap-section"
      query={organization}
      notFoundTitle="Organization not found"
    >
      {(o) => {
        const pastInteractions = links.data ? filterPastLinkedInteractions(links.data.interactions) : []
        const summaryText = o.summary ? sanitizeSnippet(o.summary) : null

        return (
          <>
            <header className="flex flex-col gap-3">
              <div className="flex items-center gap-3 pr-9">
                <OrganizationAvatar name={o.name} large />
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-2xl font-semibold tracking-tight">{o.name}</h1>
                    {o.archivedAt ? <Badge>Archived</Badge> : null}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-1 text-base text-muted-foreground">
                    <span>{o.industry ?? o.kind}</span>
                    {(o.industry || o.kind) && o.location ? <span>·</span> : null}
                    <span>{o.location}</span>
                  </div>
                  {o.headline ? (
                    <p className="mt-0.5 text-sm text-muted-foreground">{o.headline}</p>
                  ) : null}
                </div>
              </div>
              {o.domain || o.website ? (
                <div className="flex flex-wrap items-center gap-3 text-sm text-primary">
                  {o.domain ? <CopyChip value={o.domain} icon={Globe} /> : null}
                  {o.website && o.website !== o.domain ? <DetailLink href={o.website} /> : null}
                </div>
              ) : null}
              {summaryText ? (
                <p className="lb-prose text-base leading-normal">{summaryText}</p>
              ) : null}
            </header>

            {/* Actionable context immediately above the fold */}
            {links.data ? (
              <>
                <LinkedRecords
                  profile
                  title="People"
                  records={people}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <DossierTasksSection
                  title="Open tasks"
                  key={id}
                  tasks={links.data.tasks}
                  onUnlink={onUnlink}
                  onOpenTask={(task) => openInspector({ kind: 'task', id: task.id })}
                />
                <LinkedRecords
                  profile
                  title="Recent interactions"
                  records={pastInteractions}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  profile
                  title="Projects"
                  records={links.data.projects}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  profile
                  title="Documents"
                  records={links.data.documents}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
              </>
            ) : null}

            <WarmIntroPathsSection
              target={{ kind: 'organization', id }}
              limit={6}
              onOpenPerson={(personId) => openInspector({ kind: 'person', id: personId })}
            />

            {/* Populated details only; empty attributes tucked cleanly behind disclosure */}
            <DetailFields
              hideEmpty
              fields={[
                { label: 'Website', value: <DetailLink href={o.website} /> },
                { label: 'Kind', value: o.industry ? o.kind : null },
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
