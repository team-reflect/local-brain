import type { ReactNode } from 'react'
import {
  formatInteractionNotes,
  sanitizeSnippet,
  type InteractionEventDetail,
  type InteractionEventFlightSegment,
} from '@local-brain/core'
import { ChatMarkdown } from '../../components/chat/chat-markdown'
import { DossierTasksSection } from '../../components/detail'
import { DetailFields, InitialsAvatar } from '../../components/detail-fields'
import { DetailPage } from '../../components/detail-page'
import { openLinkedRecord, useInspector } from '../../components/inspector-sheet'
import { LinkedRecords } from '../../components/linked-records'
import { PageHead } from '../../components/page-head'
import { Section } from '../../components/section'
import { formatLocalDateTime } from '../../lib/date-format'
import {
  useInteraction,
  useInteractionEventDetail,
  useInteractionLinks,
  useInteractionParticipants,
  useUnlinkFrom,
} from '../../lib/queries'
import { useRouter } from '../../routing/router'

export function InteractionDetail({ id }: { id: string }): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const interaction = useInteraction(id)
  const eventDetail = useInteractionEventDetail(id, interaction.data?.kind === 'event')
  const participants = useInteractionParticipants(id)
  const links = useInteractionLinks(id)
  const onUnlink = useUnlinkFrom({ kind: 'interaction', id })

  return (
    <DetailPage query={interaction} notFoundTitle="Interaction not found">
      {(i) => {
        const cleanSummary = i.summary ? sanitizeSnippet(i.summary) : null
        const cleanBody = formatInteractionNotes(i.bodyText)

        return (
          <>
            <PageHead eyebrow={i.kind} title={i.title ?? 'Interaction'} />
            <DetailFields
              hideEmpty
              fields={[
                {
                  label: 'Occurred',
                  value: i.occurredAt ? (
                    <span className="tabular-nums font-mono text-xs">
                      {formatLocalDateTime(i.occurredAt)}
                    </span>
                  ) : null,
                },
                { label: 'Location', value: i.location },
              ]}
            />
            {cleanSummary ? (
              <p className="lb-prose text-sm leading-relaxed text-muted-foreground">
                {cleanSummary}
              </p>
            ) : null}
            {i.kind === 'event' && eventDetail.data ? (
              <EventDetailSection eventDetail={eventDetail.data} />
            ) : null}
            <Section title="Participants">
              {participants.data && participants.data.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {participants.data.map((person) => (
                    <li key={person.id} className="group flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openInspector({ kind: 'person', id: person.id })}
                        className="flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-secondary/60"
                      >
                        <InitialsAvatar name={person.fullName} size="sm" />
                        <span className="truncate font-medium">{person.fullName}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Unlink ${person.fullName}`}
                        title="Unlink"
                        onClick={() =>
                          onUnlink({
                            kind: 'person',
                            id: person.id,
                            title: person.fullName,
                            subtitle: null,
                          })
                        }
                        className="shrink-0 rounded-md px-2 py-1 text-[11px] text-muted-foreground opacity-0 hover:text-destructive focus:opacity-100 group-hover:opacity-100"
                      >
                        Unlink
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">No linked participants.</p>
              )}
            </Section>
            {cleanBody ? (
              <Section title="Notes">
                <ChatMarkdown text={cleanBody} className="lb-prose text-sm" />
              </Section>
            ) : null}
            {links.data ? (
              <>
                <DossierTasksSection
                  key={id}
                  tasks={links.data.tasks}
                  onUnlink={onUnlink}
                  onOpenTask={(task) => openInspector({ kind: 'task', id: task.id })}
                />
                <LinkedRecords
                  title="Projects"
                  records={links.data.projects}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Organizations"
                  records={links.data.organizations}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Documents"
                  records={links.data.documents}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Assets"
                  records={links.data.assets}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
              </>
            ) : null}
          </>
        )
      }}
    </DetailPage>
  )
}

function EventDetailSection({ eventDetail }: { eventDetail: InteractionEventDetail }): ReactNode {
  const { details, booking, lodgingStay, flightSegments } = eventDetail
  return (
    <Section title="Event">
      <div className="flex flex-col gap-4">
        {details ? (
          <DetailFields
            hideEmpty
            fields={[
              { label: 'Subtype', value: formatOptionalText(details.subtype) },
              { label: 'Status', value: formatOptionalText(details.status) },
              {
                label: 'Local start',
                value: formatZonedTime(details.startLocalAt, details.startTimezone),
              },
              {
                label: 'Local end',
                value: formatZonedTime(details.endLocalAt, details.endTimezone),
              },
              { label: 'Venue', value: formatOptionalText(details.venueName) },
              { label: 'Address', value: formatOptionalText(details.address) },
              { label: 'Provider', value: formatOptionalText(details.providerName) },
              { label: 'Source', value: formatOptionalText(details.sourceCompleteness) },
              { label: 'Review', value: formatOptionalText(details.needsReviewReason) },
            ]}
          />
        ) : null}
        {booking ? (
          <DetailFields
            hideEmpty
            fields={[
              { label: 'Booking type', value: formatOptionalText(booking.bookingType) },
              { label: 'Reference', value: formatOptionalText(booking.confirmationReference) },
              { label: 'Channel', value: formatOptionalText(booking.bookingChannel) },
              { label: 'Provider', value: formatOptionalText(booking.providerName) },
              { label: 'Party count', value: formatNumber(booking.partyCount) },
              { label: 'Guest count', value: formatNumber(booking.guestCount) },
              { label: 'Contact', value: formatJson(booking.contactJson) },
              { label: 'Cost', value: formatJson(booking.costJson) },
              { label: 'Policy', value: formatJson(booking.cancellationPolicyJson) },
            ]}
          />
        ) : null}
        {lodgingStay ? (
          <DetailFields
            hideEmpty
            fields={[
              { label: 'Property', value: formatOptionalText(lodgingStay.propertyName) },
              { label: 'Check-in', value: formatOptionalText(lodgingStay.checkInLocalAt) },
              { label: 'Check-out', value: formatOptionalText(lodgingStay.checkOutLocalAt) },
              { label: 'Nights', value: formatNumber(lodgingStay.nights) },
              { label: 'Rooms', value: formatNumber(lodgingStay.roomCount) },
              { label: 'Room details', value: formatJson(lodgingStay.roomsJson) },
              { label: 'Guests', value: formatJson(lodgingStay.guestsJson) },
              { label: 'Benefits', value: formatJson(lodgingStay.benefitsJson) },
              { label: 'Policies', value: formatJson(lodgingStay.policiesJson) },
              { label: 'Arrival', value: formatOptionalText(lodgingStay.arrivalNotes) },
            ]}
          />
        ) : null}
        {flightSegments.length > 0 ? (
          <div className="flex flex-col gap-3">
            {flightSegments.map((segment) => (
              <FlightSegment key={segment.segmentIndex} segment={segment} />
            ))}
          </div>
        ) : null}
      </div>
    </Section>
  )
}

function FlightSegment({ segment }: { segment: InteractionEventFlightSegment }): ReactNode {
  const route = [segment.originCode, segment.destinationCode].filter(Boolean).join(' to ')
  const flight = [segment.carrierCode, segment.flightNumber].filter(Boolean).join(' ')
  return (
    <div className="border-l border-border pl-3">
      <DetailFields
        hideEmpty
        fields={[
          { label: 'Route', value: formatOptionalText(route) },
          { label: 'Flight', value: formatOptionalText(flight || segment.carrierName) },
          { label: 'Class', value: formatOptionalText(segment.serviceClass) },
          {
            label: 'Departs',
            value: formatZonedTime(segment.departureLocalAt, segment.originTimezone),
          },
          {
            label: 'Arrives',
            value: formatZonedTime(segment.arrivalLocalAt, segment.destinationTimezone),
          },
          { label: 'Duration', value: formatDuration(segment.durationMinutes) },
          { label: 'Reference', value: formatOptionalText(segment.confirmationReference) },
          { label: 'Passengers', value: formatJson(segment.passengersJson) },
        ]}
      />
    </div>
  )
}

function formatOptionalText(value: string | null | undefined): string | null {
  return value && value.trim() ? value : null
}

function formatNumber(value: number | null | undefined): string | null {
  return value === null || value === undefined ? null : String(value)
}

function formatZonedTime(
  value: string | null | undefined,
  timezone: string | null | undefined,
): string | null {
  if (!value) {
    return null
  }
  return timezone ? `${value} ${timezone}` : value
}

function formatDuration(value: number | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null
  }
  const hours = Math.floor(value / 60)
  const minutes = value % 60
  if (hours === 0) {
    return `${minutes}m`
  }
  if (minutes === 0) {
    return `${hours}h`
  }
  return `${hours}h ${minutes}m`
}

function formatJson(value: string | null | undefined): ReactNode {
  if (!value) {
    return null
  }
  try {
    return (
      <span className="break-words font-mono text-xs">
        {JSON.stringify(JSON.parse(value))}
      </span>
    )
  } catch {
    return <span className="break-words font-mono text-xs">{value}</span>
  }
}
