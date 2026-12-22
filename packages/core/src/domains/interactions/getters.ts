import { sql, type RawBuilder, type Selectable } from 'kysely'
import type {
  InteractionEventBookings,
  InteractionEventDetails,
  InteractionEventFlightSegments,
  InteractionEventLodgingStays,
  InteractionParticipants,
  Interactions,
  People,
} from '@local-brain/db'
import { db } from '../../db/client'
import { julianDaySql } from '../../db/julian-day'
import { localDateString, nowIso } from '../../db/time'
import {
  DAY_MS,
  parseChannelFromMetadata,
  selectUpcomingCandidates,
} from './upcoming-events'

export type Interaction = Selectable<Interactions>
export type InteractionParticipant = Selectable<People>
export type InteractionParticipantRow = Selectable<InteractionParticipants>
export type InteractionEventDetailsRow = Selectable<InteractionEventDetails>
export type InteractionEventBooking = Selectable<InteractionEventBookings>
export type InteractionEventLodgingStay = Selectable<InteractionEventLodgingStays>
export type InteractionEventFlightSegment = Selectable<InteractionEventFlightSegments>

export interface InteractionEventDetail {
  details?: InteractionEventDetailsRow
  booking?: InteractionEventBooking
  lodgingStay?: InteractionEventLodgingStay
  flightSegments: InteractionEventFlightSegment[]
}

/** Time window filter for {@link listInteractions}. */
export type InteractionTimeframe = 'past' | 'upcoming' | 'all'

export interface ListInteractionsOptions {
  includeArchived?: boolean
  limit?: number
  /**
   * Filter interactions relative to `asOf` (default `'all'` for backwards compatibility).
   * - `'past'`: `occurred_at IS NOT NULL AND occurred_at <= asOf`, newest first.
   * - `'upcoming'`: `occurred_at IS NOT NULL AND occurred_at >= asOf`, soonest first.
   * - `'all'`: no time bound, `occurred_at DESC`.
   */
  timeframe?: InteractionTimeframe
  /** Only include interactions with `occurred_at <= before` (ISO 8601). */
  before?: string
  /** Only include interactions with `occurred_at >= after` (ISO 8601). */
  after?: string
  /** Reference ISO 8601 timestamp for `timeframe` (defaults to {@link nowIso}). */
  asOf?: string
  /** Restrict to a single interaction kind (e.g. `'event'`, `'email'`, `'meeting'`). */
  kind?: string
}

export interface ListRecentInteractionsOptions {
  includeArchived?: boolean
  limit?: number
  /** Reference ISO 8601 timestamp; defaults to {@link nowIso}. */
  asOf?: string
  /** Restrict to a single interaction kind. */
  kind?: string
}

export interface UpcomingEvent {
  id: string
  kind: string
  title: string | null
  occurredAt: string
  endedAt: string | null
  durationSeconds: number | null
  location: string | null
  summary: string | null
  /** Derived provider/calendar/channel label from event details or metadataJson. */
  channel: string | null
  metadataJson: string | null
  originalUrl: string | null
  isAllDay: boolean
  subtype: string | null
  venueName: string | null
  projects: Array<{ id: string; name: string }>
  people: Array<{ id: string | null; name: string }>
}

export interface ListUpcomingEventsOptions {
  /** Horizon in days ahead of `asOf` (default `7`, clamped to `1..365`). */
  days?: number
  /** Maximum events to return. */
  limit?: number
  /** Reference ISO 8601 timestamp (defaults to {@link nowIso}). */
  asOf?: string
  /**
   * When `true`, query a `days`-day local calendar window starting at local
   * midnight of `asOf` through `23:59:59.999` on the final local day (including
   * events from earlier today). When `false` (default), query `[asOf, asOf + days * 24h]`.
   */
  includeEarlierToday?: boolean
}

const DEFAULT_UPCOMING_DAYS = 7
const MIN_UPCOMING_DAYS = 1
const MAX_UPCOMING_DAYS = 365
const UPCOMING_INTERACTION_KINDS = ['event', 'meeting'] as const

const occurredDay = julianDaySql(sql.ref('interactions.occurred_at'))

/** An instant comparison: stored timestamps may carry offsets, so text order is not time order. */
function occurredRelativeTo(operator: '<=' | '>=', instant: string): RawBuilder<boolean> {
  return sql<boolean>`${occurredDay} ${sql.raw(operator)} julianday(${instant})`
}

/** Interactions ordered by occurrence (newest first, or soonest first for `timeframe: 'upcoming'`). */
export function listInteractions(options: ListInteractionsOptions = {}): Promise<Interaction[]> {
  let query = db.selectFrom('interactions').selectAll()
  if (!options.includeArchived) {
    query = query.where('archivedAt', 'is', null)
  }
  if (options.kind !== undefined) {
    query = query.where('kind', '=', options.kind)
  }

  const timeframe = options.timeframe ?? 'all'
  if (timeframe === 'past') {
    const cutoff = options.asOf ?? nowIso()
    query = query.where(occurredRelativeTo('<=', cutoff))
  } else if (timeframe === 'upcoming') {
    const cutoff = options.asOf ?? nowIso()
    query = query.where(occurredRelativeTo('>=', cutoff))
  }

  if (options.before !== undefined) {
    query = query.where(occurredRelativeTo('<=', options.before))
  }
  if (options.after !== undefined) {
    query = query.where(occurredRelativeTo('>=', options.after))
  }

  query = query.orderBy(occurredDay, timeframe === 'upcoming' ? 'asc' : 'desc')
  if (options.limit !== undefined) {
    query = query.limit(options.limit)
  }
  return query.execute()
}

/** Past interactions (`occurred_at <= asOf`), most recent first. */
export function listRecentInteractions(
  options: ListRecentInteractionsOptions = {},
): Promise<Interaction[]> {
  return listInteractions({ ...options, timeframe: 'past' })
}

/**
 * Upcoming calendar/event/meeting interactions in `[asOf, asOf + days]` (or the
 * `days`-day local calendar window starting at local midnight of `asOf` when
 * `includeEarlierToday` is `true`), deduplicated across overlapping calendar
 * imports and ordered soonest first by true start timestamp, enriched with
 * linked projects and participants in two batched queries.
 */
export async function listUpcomingEvents(
  options: ListUpcomingEventsOptions = {},
): Promise<UpcomingEvent[]> {
  const startIso = options.asOf ?? nowIso()
  const parsedRefMs = Date.parse(startIso)
  const refMs = Number.isNaN(parsedRefMs) ? Date.now() : parsedRefMs
  const refDate = new Date(refMs)
  const rawDays = options.days ?? DEFAULT_UPCOMING_DAYS
  const days = Math.max(
    MIN_UPCOMING_DAYS,
    Math.min(MAX_UPCOMING_DAYS, Number.isFinite(rawDays) ? Math.floor(rawDays) : DEFAULT_UPCOMING_DAYS),
  )
  const startMs = options.includeEarlierToday
    ? new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 0, 0, 0, 0).getTime()
    : refMs
  const endMs = options.includeEarlierToday
    ? new Date(
        refDate.getFullYear(),
        refDate.getMonth(),
        refDate.getDate() + days,
        0,
        0,
        0,
        0,
      ).getTime() - 1
    : refMs + days * DAY_MS
  const startLocalDate = localDateString(new Date(startMs))
  const endLocalDate = localDateString(new Date(endMs))

  // Pad the SQL lexicographical bounds by +/- 1 day so rows stored with local
  // timezone offsets up to +/-14h or date-only YYYY-MM-DD strings are never
  // dropped before exact timestamp filtering, deduping, and sorting in TS.
  const sqlLowerBound = new Date(startMs - DAY_MS).toISOString().slice(0, 10)
  const sqlUpperBound = `${new Date(endMs + DAY_MS).toISOString().slice(0, 10)}T23:59:59.999Z`

  const rows = await db
    .selectFrom('interactions')
    .leftJoin('interactionEventDetails', 'interactionEventDetails.interactionId', 'interactions.id')
    .leftJoin('interactionEventBookings', 'interactionEventBookings.interactionId', 'interactions.id')
    .leftJoin(
      'interactionEventLodgingStays',
      'interactionEventLodgingStays.interactionId',
      'interactions.id',
    )
    .select([
      'interactions.id as id',
      'interactions.kind as kind',
      'interactions.title as title',
      'interactions.occurredAt as occurredAt',
      'interactions.endedAt as endedAt',
      'interactions.durationSeconds as durationSeconds',
      'interactions.location as location',
      'interactions.summary as summary',
      'interactions.metadataJson as metadataJson',
      'interactions.originalUrl as originalUrl',
      'interactions.updatedAt as updatedAt',
      'interactionEventDetails.interactionId as eventDetailsId',
      'interactionEventBookings.interactionId as bookingId',
      'interactionEventLodgingStays.interactionId as lodgingStayId',
      'interactionEventDetails.providerName as providerName',
      'interactionEventDetails.isAllDay as isAllDay',
      'interactionEventDetails.subtype as subtype',
      'interactionEventDetails.venueName as venueName',
    ])
    .where('interactions.archivedAt', 'is', null)
    .where('interactions.kind', 'in', [...UPCOMING_INTERACTION_KINDS])
    .where('interactions.occurredAt', 'is not', null)
    .where('interactions.occurredAt', '>=', sqlLowerBound)
    .where('interactions.occurredAt', '<=', sqlUpperBound)
    .orderBy('interactions.occurredAt', 'asc')
    .execute()

  if (rows.length === 0) return []

  const selected = selectUpcomingCandidates(rows, {
    startMs,
    endMs,
    startLocalDate,
    endLocalDate,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  })
  if (selected.length === 0) return []

  const eventIds = selected.map((item) => item.row.id)
  const [projectRows, participantRows] = await Promise.all([
    db
      .selectFrom('projectInteractions')
      .innerJoin('projects', 'projects.id', 'projectInteractions.projectId')
      .select([
        'projectInteractions.interactionId as interactionId',
        'projects.id as projectId',
        'projects.name as projectName',
      ])
      .where('projectInteractions.interactionId', 'in', eventIds)
      .where('projects.archivedAt', 'is', null)
      .orderBy('projects.name', 'asc')
      .execute(),
    db
      .selectFrom('interactionParticipants')
      .leftJoin('people', 'people.id', 'interactionParticipants.personId')
      .select([
        'interactionParticipants.interactionId as interactionId',
        'interactionParticipants.personId as personId',
        'interactionParticipants.displayName as displayName',
        'interactionParticipants.handle as handle',
        'people.fullName as fullName',
        'people.archivedAt as personArchivedAt',
      ])
      .where('interactionParticipants.interactionId', 'in', eventIds)
      .orderBy('interactionParticipants.createdAt', 'asc')
      .execute(),
  ])

  const projectsByEvent = new Map<string, Array<{ id: string; name: string }>>()
  for (const row of projectRows) {
    const list = projectsByEvent.get(row.interactionId) ?? []
    if (!list.some((item) => item.id === row.projectId)) {
      list.push({ id: row.projectId, name: row.projectName })
      projectsByEvent.set(row.interactionId, list)
    }
  }

  const peopleByEvent = new Map<string, Array<{ id: string | null; name: string }>>()
  for (const row of participantRows) {
    if (row.personId !== null && row.personArchivedAt !== null) continue
    const name = row.fullName ?? row.displayName ?? row.handle
    if (!name) continue
    const list = peopleByEvent.get(row.interactionId) ?? []
    const duplicate = row.personId !== null
      ? list.some((item) => item.id === row.personId)
      : list.some((item) => item.id === null && item.name === name)
    if (!duplicate) {
      list.push({ id: row.personId, name })
      peopleByEvent.set(row.interactionId, list)
    }
  }

  return selected.map(({ row, isDateOnly }) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    occurredAt: row.occurredAt,
    endedAt: row.endedAt,
    durationSeconds: row.durationSeconds,
    location: row.location,
    summary: row.summary,
    channel: row.providerName ?? parseChannelFromMetadata(row.metadataJson),
    metadataJson: row.metadataJson,
    originalUrl: row.originalUrl,
    isAllDay: row.isAllDay === 1 || isDateOnly,
    subtype: row.subtype,
    venueName: row.venueName,
    projects: projectsByEvent.get(row.id) ?? [],
    people: peopleByEvent.get(row.id) ?? [],
  }))
}

export function getInteraction(id: string): Promise<Interaction | undefined> {
  return db.selectFrom('interactions').selectAll().where('id', '=', id).executeTakeFirst()
}

export async function getInteractionEventDetail(
  interactionId: string,
): Promise<InteractionEventDetail | undefined> {
  const [details, booking, lodgingStay, flightSegments] = await Promise.all([
    db
      .selectFrom('interactionEventDetails')
      .selectAll()
      .where('interactionId', '=', interactionId)
      .executeTakeFirst(),
    db
      .selectFrom('interactionEventBookings')
      .selectAll()
      .where('interactionId', '=', interactionId)
      .executeTakeFirst(),
    db
      .selectFrom('interactionEventLodgingStays')
      .selectAll()
      .where('interactionId', '=', interactionId)
      .executeTakeFirst(),
    db
      .selectFrom('interactionEventFlightSegments')
      .selectAll()
      .where('interactionId', '=', interactionId)
      .orderBy('segmentIndex', 'asc')
      .execute(),
  ])

  if (
    details === undefined &&
    booking === undefined &&
    lodgingStay === undefined &&
    flightSegments.length === 0
  ) {
    return undefined
  }
  const eventDetail: InteractionEventDetail = { flightSegments }
  if (details !== undefined) {
    eventDetail.details = details
  }
  if (booking !== undefined) {
    eventDetail.booking = booking
  }
  if (lodgingStay !== undefined) {
    eventDetail.lodgingStay = lodgingStay
  }
  return eventDetail
}

/**
 * Names for visible activity rows. Skip the user's own record and unresolved
 * handles so a missing contact falls back to the activity channel.
 */
export async function listInteractionParticipantNames(
  interactionIds: readonly string[],
): Promise<Array<{ interactionId: string; personName: string }>> {
  if (!interactionIds.length) return []
  return db
    .selectFrom('interactionParticipants')
    .innerJoin('people', 'people.id', 'interactionParticipants.personId')
    .select(['interactionParticipants.interactionId', 'people.fullName as personName'])
    .where('interactionParticipants.interactionId', 'in', interactionIds)
    .where('people.archivedAt', 'is', null)
    .where('people.isSelf', '=', 0)
    .distinct()
    .orderBy('people.fullName', 'asc')
    .execute()
}

/** The non-archived people linked to an interaction via `interaction_participants`. */
export function listInteractionParticipants(
  interactionId: string,
): Promise<InteractionParticipant[]> {
  return db
    .selectFrom('people')
    .innerJoin('interactionParticipants', 'interactionParticipants.personId', 'people.id')
    .where('interactionParticipants.interactionId', '=', interactionId)
    .where('people.archivedAt', 'is', null)
    .selectAll('people')
    .execute()
}

/** Raw participant rows, including unresolved imported handles with no person row. */
export function listInteractionParticipantRows(
  interactionId: string,
): Promise<InteractionParticipantRow[]> {
  return db
    .selectFrom('interactionParticipants')
    .selectAll()
    .where('interactionId', '=', interactionId)
    .orderBy('createdAt', 'asc')
    .execute()
}
