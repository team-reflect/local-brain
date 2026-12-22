import type { ReactNode } from 'react'
import { Mail, MapPin, Phone } from 'lucide-react'
import { sanitizeSnippet, type LinkedRecord } from '@local-brain/core'
import { Badge } from '../../components/badge'
import {
  DetailLink,
  DetailNote,
  DossierTasksSection,
  ImportantDatesSection,
  PersonAffiliationsSection,
  PersonConnectionsSection,
  PersonContactSection,
  SourceTrailSection,
  StrengthMeter,
  WarmIntroPathsSection,
} from '../../components/detail'
import { CopyChip, DetailFields, InitialsAvatar } from '../../components/detail-fields'
import { DetailPage } from '../../components/detail-page'
import {
  openLinkedRecord,
  useInspector,
  type InspectorTargetKind,
} from '../../components/inspector-sheet'
import { LinkedRecords } from '../../components/linked-records'
import { MemoryList } from '../../components/memory-list'
import { formatLastSeen, localCalendarDay } from '../../lib/date-format'
import {
  useExternalIdentities,
  useMemoriesForRecord,
  usePerson,
  usePersonAffiliations,
  usePersonEmails,
  usePersonLinks,
  usePersonPhones,
  useRecordProvenance,
  useUnlinkFrom,
} from '../../lib/queries'
import { filterPastLinkedInteractions } from '../../lib/record-format'
import { useRouter } from '../../routing/router'

const EVIDENCE_INSPECTOR_KINDS = new Set<InspectorTargetKind>([
  'interaction',
  'document',
  'person',
  'organization',
  'project',
  'task',
])

function isInspectorRecordKind(value: string): value is InspectorTargetKind {
  return EVIDENCE_INSPECTOR_KINDS.has(value as InspectorTargetKind)
}

function fullLocation({
  location,
  city,
  region,
  country,
}: {
  location: string | null
  city: string | null
  region: string | null
  country: string | null
}): string | null {
  const structured = [city, region, country].filter(Boolean).join(', ')
  return location ?? (structured || null)
}

/** A person profile, with current colleagues when opened from the directory. */
export function PersonDetail({
  id,
  colleagues,
}: {
  id: string
  colleagues?: ReadonlyMap<string, ReadonlyMap<string, LinkedRecord>>
}): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const person = usePerson(id)
  const links = usePersonLinks(id)
  const emails = usePersonEmails(id)
  const phones = usePersonPhones(id)
  const affiliations = usePersonAffiliations(id)
  const memories = useMemoriesForRecord('person', id)
  const identities = useExternalIdentities('person', id)
  const provenance = useRecordProvenance('person', id)
  const onUnlink = useUnlinkFrom({ kind: 'person', id })

  return (
    <DetailPage
      className="lb-dossier mx-auto flex max-w-2xl flex-col gap-section"
      query={person}
      notFoundTitle="Person not found"
    >
      {(p) => {
        const currentAffiliation = affiliations.data?.find((affiliation) => affiliation.isCurrent)
        const currentOrganization = currentAffiliation?.organizationName
        const currentRole =
          [p.currentTitle ?? currentAffiliation?.title, currentOrganization]
            .filter(Boolean)
            .join(' at ') || null

        const heroEmail =
          p.primaryEmail ??
          emails.data?.find((entry) => entry.isPrimary)?.email ??
          emails.data?.[0]?.email ??
          null
        const heroPhone =
          p.primaryPhone ??
          phones.data?.find((entry) => entry.isPrimary)?.phone ??
          phones.data?.[0]?.phone ??
          null

        const excludeEmails = heroEmail ? new Set([heroEmail.trim().toLowerCase()]) : undefined
        const excludePhones = heroPhone ? new Set([heroPhone.trim()]) : undefined
        const lastSeenLabel = formatLastSeen(p.lastSeenAt)
        const pastInteractions = links.data ? filterPastLinkedInteractions(links.data.interactions) : []
        const summaryText = p.summary ? sanitizeSnippet(p.summary) : null
        const location = fullLocation(p)
        const title = p.currentTitle ?? currentAffiliation?.title
        const coworkers = currentAffiliation
          ? colleagues?.get(currentAffiliation.organizationId)
          : undefined

        return (
          <>
            <header className="flex flex-col gap-3">
              <div className="flex items-center gap-3 pr-9">
                <InitialsAvatar name={p.fullName} filled className="size-12 text-xl font-medium" />
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-2xl font-semibold tracking-tight">{p.fullName}</h1>
                    {p.isSelf ? <Badge tone="accent">You</Badge> : null}
                    {p.archivedAt ? <Badge>Archived</Badge> : null}
                  </div>
                  {currentAffiliation && currentOrganization ? (
                    <p className="mt-0.5 text-base text-muted-foreground">
                      {title ? `${title} at ` : null}
                      <button
                        type="button"
                        className="rounded text-left text-primary hover:underline"
                        onClick={() =>
                          openInspector({ kind: 'organization', id: currentAffiliation.organizationId })
                        }
                      >
                        {currentOrganization}
                      </button>
                    </p>
                  ) : p.headline || currentRole ? (
                    <p className="mt-0.5 text-base text-muted-foreground">
                      {p.headline ?? currentRole}
                    </p>
                  ) : null}
                  {p.relationshipStrength || lastSeenLabel ? (
                    <div className="mt-1 flex flex-wrap items-center gap-2.5">
                      <StrengthMeter strength={p.relationshipStrength} />
                      {lastSeenLabel ? (
                        <span
                          title={p.lastSeenAt ?? undefined}
                          className="text-xs text-muted-foreground"
                        >
                          Last seen{' '}
                          {lastSeenLabel === 'Today' || lastSeenLabel === 'Yesterday'
                            ? lastSeenLabel.toLowerCase()
                            : lastSeenLabel}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
              {heroEmail || heroPhone || location ? (
                <div
                  className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm"
                  aria-label="Primary contact"
                >
                  {heroEmail ? <CopyChip value={heroEmail} icon={Mail} /> : null}
                  {heroPhone ? <CopyChip value={heroPhone} icon={Phone} /> : null}
                  {location ? (
                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <MapPin aria-hidden size={15} className="shrink-0" /> {location}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {summaryText ? (
                <p className="lb-prose text-base leading-normal">{summaryText}</p>
              ) : null}
            </header>

            {/* Actionable context immediately above the fold */}
            {links.data ? (
              <>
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
              </>
            ) : null}

            {currentOrganization && coworkers ? (
              <LinkedRecords
                profile
                title={`Also at ${currentOrganization}`}
                records={Array.from(coworkers.values()).filter((record) => record.id !== id)}
                onOpenRecord={(record) => openInspector({ kind: 'person', id: record.id })}
              />
            ) : null}

            {!p.isSelf ? (
              <WarmIntroPathsSection
                target={{ kind: 'person', id }}
                limit={4}
                onOpenPerson={(personId) => openInspector({ kind: 'person', id: personId })}
              />
            ) : null}

            <PersonConnectionsSection
              personId={id}
              personName={p.fullName}
              isSelf={Boolean(p.isSelf)}
              onOpenPerson={(personId) => openInspector({ kind: 'person', id: personId })}
              onOpenEvidence={(recordType, recordId) => {
                if (isInspectorRecordKind(recordType)) {
                  openInspector({ kind: recordType, id: recordId })
                }
              }}
            />

            {memories.data ? (
              <MemoryList records={memories.data} recordType="person" recordId={id} />
            ) : null}

            {links.data ? (
              <>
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
                <LinkedRecords
                  profile
                  title="Organizations"
                  records={links.data.organizations}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
              </>
            ) : null}

            {/* Zero empty "—" wall: only populated metadata shown upfront */}
            <DetailFields
              hideEmpty
              fields={[
                { label: 'Preferred name', value: p.preferredName },
                { label: 'Current role', value: currentRole },
                { label: 'Department', value: p.currentDepartment },
                { label: 'Role family', value: p.roleFamily },
                { label: 'Seniority', value: p.seniority },
                {
                  label: 'Headline',
                  value: currentOrganization && p.headline !== currentRole ? p.headline : null,
                },
                { label: 'Timezone', value: p.timezone },
                { label: 'LinkedIn', value: <DetailLink href={p.linkedinUrl} /> },
                { label: 'Website', value: <DetailLink href={p.website} /> },
                {
                  label: 'Last seen',
                  value: p.lastSeenAt ? (
                    <span className="tabular-nums font-mono text-xs">{localCalendarDay(p.lastSeenAt)}</span>
                  ) : null,
                },
                { label: 'Archived', value: p.archivedAt?.slice(0, 10) ?? null },
              ]}
            />

            <PersonContactSection
              emails={emails.data}
              phones={phones.data}
              excludeEmails={excludeEmails}
              excludePhones={excludePhones}
            />
            <PersonAffiliationsSection
              affiliations={affiliations.data}
              onOpenOrganization={(orgId) => openInspector({ kind: 'organization', id: orgId })}
            />
            <ImportantDatesSection value={p.importantDatesJson} />
            <DetailNote title="Notes">{p.notes}</DetailNote>
            <SourceTrailSection identities={identities.data} provenance={provenance.data} />
          </>
        )
      }}
    </DetailPage>
  )
}
