import type { ReactNode } from 'react'
import { ChevronRight, ExternalLink, Repeat, Video } from 'lucide-react'
import type {
  CalendarAttendeeStatus,
  LiveCalendarAttendee,
  LiveCalendarEvent,
} from '@local-brain/core'
import { Badge, type BadgeTone } from '../../components/badge'
import { ChatMarkdown } from '../../components/chat/chat-markdown'
import { DetailFields, InitialsAvatar } from '../../components/detail-fields'
import { useInspector } from '../../components/inspector-sheet'
import { Section } from '../../components/section'
import { sectionLabel } from '../../lib/ui'
import { cn } from '../../lib/utils'

interface ParticipantRow {
  key: string
  displayName: string
  email: string | null
  isOrganizer: boolean
  isCurrentUser: boolean
  status: CalendarAttendeeStatus
  personId: string | null
}

const RSVP_BADGE: Record<
  Exclude<CalendarAttendeeStatus, 'unknown'>,
  { label: string; tone: BadgeTone }
> = {
  accepted: { label: 'Accepted', tone: 'success' },
  tentative: { label: 'Tentative', tone: 'warning' },
  pending: { label: 'Pending', tone: 'neutral' },
  declined: { label: 'Declined', tone: 'danger' },
}

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/** Derive a friendly video-meeting host label from a meeting join URL. */
export function formatMeetingHost(rawUrl: string): string | null {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '')
    if (host === 'meet.google.com') return 'Google Meet'
    if (host === 'zoom.us' || host.endsWith('.zoom.us')) return 'Zoom'
    if (host === 'teams.microsoft.com' || host === 'teams.live.com') return 'Teams'
    if (host === 'whereby.com' || host.endsWith('.whereby.com')) return 'Whereby'
    if (host === 'cal.com' || host.endsWith('.cal.com')) return 'Cal.com'
    if (host === 'webex.com' || host.endsWith('.webex.com')) return 'Webex'
    if (host === 'facetime.apple.com') return 'FaceTime'
    return host || null
  } catch {
    return null
  }
}

/** Format a live calendar event's date and time range for the inspector metadata grid. */
export function formatLiveEventSchedule(
  event: Pick<LiveCalendarEvent, 'startsAt' | 'endsAt' | 'allDay'>,
): string {
  const start = new Date(event.startsAt)
  if (Number.isNaN(start.getTime())) return '—'

  const end = new Date(event.endsAt)
  const validEnd = !Number.isNaN(end.getTime()) && event.endsAt > event.startsAt

  const dateFmt: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }
  const timeFmt: Intl.DateTimeFormatOptions = {
    hour: 'numeric',
    minute: '2-digit',
  }

  if (event.allDay) {
    const startLabel = start.toLocaleDateString('en-US', dateFmt)
    if (!validEnd) return `All day · ${startLabel}`

    // EventKit all-day endsAt may be inclusive end-of-day or exclusive midnight next day.
    const isMidnightEnd =
      end.getHours() === 0 &&
      end.getMinutes() === 0 &&
      end.getSeconds() === 0 &&
      end.getMilliseconds() === 0
    const inclusiveEnd = isMidnightEnd ? new Date(event.endsAt - 1) : end

    const sameDay =
      start.getFullYear() === inclusiveEnd.getFullYear() &&
      start.getMonth() === inclusiveEnd.getMonth() &&
      start.getDate() === inclusiveEnd.getDate()

    if (sameDay) return `All day · ${startLabel}`
    return `All day · ${startLabel} – ${inclusiveEnd.toLocaleDateString('en-US', dateFmt)}`
  }

  const startDateLabel = start.toLocaleDateString('en-US', dateFmt)
  const startTimeLabel = start.toLocaleTimeString('en-US', timeFmt)
  if (!validEnd) return `${startDateLabel} · ${startTimeLabel}`

  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate()

  if (sameDay) {
    return `${startDateLabel} · ${startTimeLabel} – ${end.toLocaleTimeString('en-US', timeFmt)}`
  }

  return `${startDateLabel}, ${startTimeLabel} – ${end.toLocaleDateString('en-US', dateFmt)}, ${end.toLocaleTimeString('en-US', timeFmt)}`
}

function participantDedupKey(attendee: LiveCalendarAttendee): string {
  const email = attendee.email?.trim().toLowerCase()
  if (email) return `email:${email}`
  return `name:${attendee.name.trim().toLowerCase()}`
}

function attendeeDisplayName(attendee: LiveCalendarAttendee): string {
  const candidate = attendee.personName ?? attendee.name
  if (candidate.trim().length > 0) return candidate.trim()
  return attendee.email?.trim() || 'Unknown participant'
}

/** Combine organizer and attendees into a deduplicated, organizer-first participant list. */
export function buildParticipantList(
  organizer: LiveCalendarAttendee | null,
  attendees: readonly LiveCalendarAttendee[],
): ParticipantRow[] {
  const rows: ParticipantRow[] = []
  const indexByKey = new Map<string, number>()

  function upsert(attendee: LiveCalendarAttendee, isOrganizer: boolean): void {
    const key = participantDedupKey(attendee)
    const existingIndex = indexByKey.get(key)
    const displayName = attendeeDisplayName(attendee)
    const email = attendee.email?.trim() || null

    if (existingIndex !== undefined) {
      const existing = rows[existingIndex]
      if (!existing) return
      rows[existingIndex] = {
        ...existing,
        isOrganizer: existing.isOrganizer || isOrganizer,
        isCurrentUser: existing.isCurrentUser || attendee.isCurrentUser,
        status: existing.status === 'unknown' ? attendee.status : existing.status,
        personId: existing.personId ?? attendee.personId,
        displayName: existing.personId
          ? existing.displayName
          : attendee.personId
            ? displayName
            : existing.displayName,
        email: existing.email ?? email,
      }
      return
    }

    indexByKey.set(key, rows.length)
    rows.push({
      key,
      displayName,
      email,
      isOrganizer,
      isCurrentUser: attendee.isCurrentUser,
      status: attendee.status,
      personId: attendee.personId,
    })
  }

  if (organizer) upsert(organizer, true)
  for (const attendee of attendees) {
    if (!attendee.isPerson) continue
    upsert(attendee, false)
  }

  return rows
}

/**
 * Slide-over detail view for a live macOS EventKit calendar event. Displays
 * calendar identity, date/time range, join-meeting action, attendees linked to
 * Local Brain person dossiers, and sanitized markdown notes.
 */
export function CalendarEventDetail({ event }: { event: LiveCalendarEvent }): ReactNode {
  const { openInspector } = useInspector()
  const participants = buildParticipantList(event.organizer, event.attendees)
  const joinUrl = isSafeHttpUrl(event.meetingUrl) ? event.meetingUrl : null
  const meetingHost = joinUrl ? formatMeetingHost(joinUrl) : null
  const cleanNotes = event.cleanNotes?.trim() || null

  const showSource =
    event.calendarSource.trim().length > 0 &&
    event.calendarSource.trim().toLowerCase() !== event.calendarTitle.trim().toLowerCase()

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-3 border-b border-border/70 pb-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full bg-muted-foreground/50 ring-1 ring-black/10 dark:ring-white/15"
              style={
                event.calendarColor ? { backgroundColor: event.calendarColor } : undefined
              }
            />
            <p className={sectionLabel}>
              {event.calendarTitle}
              {showSource ? ` · ${event.calendarSource}` : ''}
            </p>
          </div>
          <h1 className="mt-1 text-xl font-semibold tracking-[-0.02em] text-balance text-foreground [overflow-wrap:anywhere]">
            {event.title}
          </h1>
        </div>

        {joinUrl ? (
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={joinUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 cursor-default select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-3 text-xs font-medium leading-none text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_1px_2px_rgba(0,0,0,0.12)] transition-[color,background-color,transform,box-shadow] duration-100 hover:bg-primary/92 hover:brightness-[1.04] active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Video aria-hidden className="size-3.5" />
              <span>Join meeting</span>
              {meetingHost ? <span className="opacity-85">· {meetingHost}</span> : null}
              <ExternalLink aria-hidden className="size-3 opacity-80" />
            </a>
          </div>
        ) : null}
      </header>

      <DetailFields
        hideEmpty
        fields={[
          {
            label: 'When',
            value: (
              <span className="lb-tabular font-mono text-xs">
                {formatLiveEventSchedule(event)}
              </span>
            ),
          },
          {
            label: 'Location',
            value: event.displayLocation,
          },
          {
            label: 'Repeats',
            value: event.recurring ? (
              <Badge tone="neutral">
                <Repeat aria-hidden className="size-3" />
                <span>Recurring</span>
              </Badge>
            ) : null,
          },
        ]}
      />

      {participants.length > 0 ? (
        <Section title="Participants">
          <ul className="flex flex-col gap-1">
            {participants.map((participant) => {
              const rsvp = participant.status !== 'unknown' ? RSVP_BADGE[participant.status] : null
              const showEmail =
                participant.email !== null &&
                participant.email.toLowerCase() !== participant.displayName.toLowerCase()

              const content = (
                <>
                  <InitialsAvatar name={participant.displayName} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {participant.displayName}
                      </span>
                      {participant.isCurrentUser ? (
                        <span className="shrink-0 text-[11px] text-muted-foreground">(You)</span>
                      ) : null}
                    </div>
                    {showEmail ? (
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {participant.email}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {participant.isOrganizer ? <Badge tone="accent">Organizer</Badge> : null}
                    {rsvp ? <Badge tone={rsvp.tone}>{rsvp.label}</Badge> : null}
                    {participant.personId ? (
                      <ChevronRight
                        aria-hidden
                        className="size-3.5 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                      />
                    ) : null}
                  </div>
                </>
              )

              const { personId } = participant
              return (
                <li key={participant.key}>
                  {personId ? (
                    <button
                      type="button"
                      onClick={() => openInspector({ kind: 'person', id: personId })}
                      className={cn(
                        'group flex w-full cursor-default select-none items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                      )}
                    >
                      {content}
                    </button>
                  ) : (
                    <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5">
                      {content}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </Section>
      ) : null}

      {cleanNotes ? (
        <Section title="Notes">
          <ChatMarkdown text={cleanNotes} className="lb-prose text-sm" />
        </Section>
      ) : null}
    </div>
  )
}
