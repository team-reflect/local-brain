//! Calendar events and meetings stored as interactions in SQLite.

use std::collections::HashMap;

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection};
use serde_json::{json, Value};

use super::dedupe::dedupe_calendar_events;
use super::range::{stored_event_window_sql, CalendarRange};
use crate::commands::report::{
    clip_text, event_instant_sql, excerpt_or_preview, interaction_excerpts_batch,
    interaction_participants_batch, INTERACTION_EXCERPT_CHARS,
};
use crate::commands::to_like_pattern_lower;
use crate::error::CliError;

/// Events and meetings in `range`, in the compact brief shape.
pub(super) fn upcoming_events(
    conn: &Connection,
    range: &CalendarRange,
    limit: i64,
) -> Result<Vec<Value>, CliError> {
    struct UpcomingRow {
        id: String,
        kind: String,
        title: Option<String>,
        occurred_at: Option<String>,
        ended_at: Option<String>,
        location: Option<String>,
        event_subtype: Option<String>,
        confirmation_code: Option<String>,
        updated_at: String,
    }

    let fetch_limit = limit.max(0).saturating_mul(3);
    let sql = format!(
        "SELECT i.id,
                i.kind,
                i.title,
                i.occurred_at,
                i.ended_at,
                i.location,
                ied.subtype,
                ieb.confirmation_reference,
                i.updated_at
         FROM interactions i
         LEFT JOIN interaction_event_details ied ON ied.interaction_id = i.id
         LEFT JOIN interaction_event_bookings ieb ON ieb.interaction_id = i.id
         WHERE i.archived_at IS NULL
           AND i.kind IN ('event', 'meeting')
           AND i.occurred_at IS NOT NULL
           AND {}
         ORDER BY {} ASC, i.id ASC
         LIMIT ?5",
        stored_event_window_sql(),
        event_instant_sql("i.occurred_at")
    );
    let mut query_params = range.sql_params(conn)?;
    query_params.push(SqlValue::from(fetch_limit));
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(query_params), |row| {
            Ok(UpcomingRow {
                id: row.get(0)?,
                kind: row.get(1)?,
                title: row.get(2)?,
                occurred_at: row.get(3)?,
                ended_at: row.get(4)?,
                location: row.get(5)?,
                event_subtype: row.get(6)?,
                confirmation_code: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let ids: Vec<&str> = rows.iter().map(|row| row.id.as_str()).collect();
    let mut participants_by_id = interaction_participants_batch(conn, &ids)?;
    let mut candidates = Vec::with_capacity(rows.len());
    for row in rows {
        let participants = participants_by_id.remove(&row.id).unwrap_or_default();
        candidates.push((
            json!({
                "id": row.id,
                "kind": row.kind,
                "title": row.title,
                "occurredAt": row.occurred_at,
                "endedAt": row.ended_at,
                "location": row.location,
                "participants": participants,
                "eventSubtype": row.event_subtype,
                "confirmationCode": row.confirmation_code,
            }),
            row.updated_at,
        ));
    }
    Ok(dedupe_calendar_events(candidates, limit.max(0) as usize))
}

/// Events and meetings in `range`, in the full `brain calendar` shape. `query` matches the title, location, text, venue,
/// lodging, confirmation code, or a participant's name.
pub(super) fn calendar_events(
    conn: &Connection,
    range: &CalendarRange,
    query: Option<&str>,
    limit: usize,
) -> Result<Vec<Value>, CliError> {
    struct CalRow {
        id: String,
        kind: String,
        title: Option<String>,
        occurred_at: Option<String>,
        ended_at: Option<String>,
        location: Option<String>,
        original_url: Option<String>,
        summary: Option<String>,
        body_preview: Option<String>,
        details_subtype: Option<String>,
        details_status: Option<String>,
        details_start_local: Option<String>,
        details_start_tz: Option<String>,
        details_end_local: Option<String>,
        details_end_tz: Option<String>,
        details_is_all_day: Option<i64>,
        details_venue: Option<String>,
        details_address: Option<String>,
        details_provider: Option<String>,
        booking_type: Option<String>,
        booking_confirmation: Option<String>,
        booking_channel: Option<String>,
        booking_provider: Option<String>,
        booking_party_count: Option<i64>,
        booking_guest_count: Option<i64>,
        updated_at: String,
    }

    let mut sql = format!(
        "SELECT i.id,
                i.kind,
                i.title,
                i.occurred_at,
                i.ended_at,
                i.location,
                i.original_url,
                i.summary,
                substr(i.body_text, 1, 1200),
                ied.subtype,
                ied.status,
                ied.start_local_at,
                ied.start_timezone,
                ied.end_local_at,
                ied.end_timezone,
                ied.is_all_day,
                ied.venue_name,
                ied.address,
                ied.provider_name,
                ieb.booking_type,
                ieb.confirmation_reference,
                ieb.booking_channel,
                ieb.provider_name,
                ieb.party_count,
                ieb.guest_count,
                i.updated_at
         FROM interactions i
         LEFT JOIN interaction_event_details ied ON ied.interaction_id = i.id
         LEFT JOIN interaction_event_bookings ieb ON ieb.interaction_id = i.id
         LEFT JOIN interaction_event_lodging_stays iel ON iel.interaction_id = i.id
         WHERE i.archived_at IS NULL
           AND i.kind IN ('event', 'meeting')
           AND i.occurred_at IS NOT NULL
           AND {}",
        stored_event_window_sql()
    );
    let mut query_params = range.sql_params(conn)?;
    if let Some(like) = query.and_then(to_like_pattern_lower) {
        sql.push_str(
            " AND (
                lower(COALESCE(i.title, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(i.location, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(i.summary, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(i.body_text, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(ied.venue_name, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(ied.address, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(iel.property_name, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(ieb.confirmation_reference, '')) LIKE ? ESCAPE '\\'
                OR EXISTS (
                  SELECT 1 FROM interaction_participants ip
                  LEFT JOIN people p ON p.id = ip.person_id
                  WHERE ip.interaction_id = i.id
                    AND (
                      lower(COALESCE(p.full_name, '')) LIKE ? ESCAPE '\\'
                      OR lower(COALESCE(ip.display_name, '')) LIKE ? ESCAPE '\\'
                    )
                )
              )",
        );
        for _ in 0..10 {
            query_params.push(SqlValue::from(like.clone()));
        }
    }
    let fetch_limit = limit.saturating_mul(3).max(limit);
    sql.push_str(&format!(
        " ORDER BY {} ASC, i.id ASC LIMIT ?",
        event_instant_sql("i.occurred_at")
    ));
    query_params.push(SqlValue::from(fetch_limit as i64));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(query_params), |row| {
            Ok(CalRow {
                id: row.get(0)?,
                kind: row.get(1)?,
                title: row.get(2)?,
                occurred_at: row.get(3)?,
                ended_at: row.get(4)?,
                location: row.get(5)?,
                original_url: row.get(6)?,
                summary: row.get(7)?,
                body_preview: row.get(8)?,
                details_subtype: row.get(9)?,
                details_status: row.get(10)?,
                details_start_local: row.get(11)?,
                details_start_tz: row.get(12)?,
                details_end_local: row.get(13)?,
                details_end_tz: row.get(14)?,
                details_is_all_day: row.get(15)?,
                details_venue: row.get(16)?,
                details_address: row.get(17)?,
                details_provider: row.get(18)?,
                booking_type: row.get(19)?,
                booking_confirmation: row.get(20)?,
                booking_channel: row.get(21)?,
                booking_provider: row.get(22)?,
                booking_party_count: row.get(23)?,
                booking_guest_count: row.get(24)?,
                updated_at: row.get(25)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let ids: Vec<&str> = rows.iter().map(|row| row.id.as_str()).collect();
    let mut participants_by_id = interaction_participants_batch(conn, &ids)?;
    let mut chunks_by_id = interaction_excerpts_batch(conn, &ids)?;
    let mut lodging_by_id = event_lodging_stays_batch(conn, &ids)?;
    let mut flights_by_id = event_flight_segments_batch(conn, &ids)?;

    let mut candidates = Vec::with_capacity(rows.len());
    for row in rows {
        let participants = participants_by_id.remove(&row.id).unwrap_or_default();
        let excerpt = excerpt_or_preview(chunks_by_id.remove(&row.id), row.body_preview);
        let lodging_stay = lodging_by_id.remove(&row.id);
        let flight_segments = flights_by_id.remove(&row.id).unwrap_or_default();
        let event_details = row.details_subtype.as_ref().map(|subtype| {
            json!({
                "subtype": subtype,
                "status": row.details_status,
                "startLocalAt": row.details_start_local,
                "startTimezone": row.details_start_tz,
                "endLocalAt": row.details_end_local,
                "endTimezone": row.details_end_tz,
                "isAllDay": row.details_is_all_day.map(|v| v != 0),
                "venueName": row.details_venue,
                "address": row.details_address,
                "providerName": row.details_provider,
            })
        });
        let has_booking = row.booking_type.is_some()
            || row.booking_confirmation.is_some()
            || row.booking_channel.is_some()
            || row.booking_provider.is_some()
            || row.booking_party_count.is_some()
            || row.booking_guest_count.is_some();
        let booking = has_booking.then(|| {
            json!({
                "bookingType": row.booking_type,
                "confirmationReference": row.booking_confirmation,
                "bookingChannel": row.booking_channel,
                "providerName": row.booking_provider,
                "partyCount": row.booking_party_count,
                "guestCount": row.booking_guest_count,
            })
        });
        candidates.push((
            json!({
                "id": row.id,
                "kind": row.kind,
                "title": row.title,
                "occurredAt": row.occurred_at,
                "endedAt": row.ended_at,
                "location": row.location,
                "originalUrl": row.original_url,
                "participants": participants,
                "summary": clip_text(row.summary, INTERACTION_EXCERPT_CHARS),
                "excerpt": excerpt,
                "eventSubtype": row.details_subtype,
                "confirmationCode": row.booking_confirmation,
                "eventDetails": event_details,
                "booking": booking,
                "lodgingStay": lodging_stay,
                "flightSegments": flight_segments,
            }),
            row.updated_at,
        ));
    }

    Ok(dedupe_calendar_events(candidates, limit))
}

fn event_lodging_stays_batch(
    conn: &Connection,
    interaction_ids: &[&str],
) -> Result<HashMap<String, Value>, CliError> {
    let mut map = HashMap::new();
    if interaction_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(interaction_ids)?;
    let mut stmt = conn.prepare(
        "SELECT interaction_id, property_name, check_in_local_at, check_out_local_at, nights, room_count, arrival_notes
         FROM interaction_event_lodging_stays
         WHERE interaction_id IN (SELECT value FROM json_each(?1))",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((
            row.get::<_, String>(0)?,
            json!({
                "propertyName": row.get::<_, Option<String>>(1)?,
                "checkInLocalAt": row.get::<_, Option<String>>(2)?,
                "checkOutLocalAt": row.get::<_, Option<String>>(3)?,
                "nights": row.get::<_, Option<i64>>(4)?,
                "roomCount": row.get::<_, Option<i64>>(5)?,
                "arrivalNotes": row.get::<_, Option<String>>(6)?,
            }),
        ))
    })?;
    for row in rows {
        let (interaction_id, stay) = row?;
        map.insert(interaction_id, stay);
    }
    Ok(map)
}

fn event_flight_segments_batch(
    conn: &Connection,
    interaction_ids: &[&str],
) -> Result<HashMap<String, Vec<Value>>, CliError> {
    let mut map: HashMap<String, Vec<Value>> = HashMap::new();
    if interaction_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(interaction_ids)?;
    let mut stmt = conn.prepare(
        "SELECT interaction_id, segment_index, carrier_name, carrier_code, flight_number, service_class,
                origin_code, origin_name, destination_code, destination_name,
                departure_local_at, arrival_local_at, departure_at, arrival_at,
                duration_minutes, confirmation_reference
         FROM interaction_event_flight_segments
         WHERE interaction_id IN (SELECT value FROM json_each(?1))
         ORDER BY interaction_id ASC, segment_index ASC",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((
            row.get::<_, String>(0)?,
            json!({
                "segmentIndex": row.get::<_, i64>(1)?,
                "carrierName": row.get::<_, Option<String>>(2)?,
                "carrierCode": row.get::<_, Option<String>>(3)?,
                "flightNumber": row.get::<_, Option<String>>(4)?,
                "serviceClass": row.get::<_, Option<String>>(5)?,
                "originCode": row.get::<_, Option<String>>(6)?,
                "originName": row.get::<_, Option<String>>(7)?,
                "destinationCode": row.get::<_, Option<String>>(8)?,
                "destinationName": row.get::<_, Option<String>>(9)?,
                "departureLocalAt": row.get::<_, Option<String>>(10)?,
                "arrivalLocalAt": row.get::<_, Option<String>>(11)?,
                "departureAt": row.get::<_, Option<String>>(12)?,
                "arrivalAt": row.get::<_, Option<String>>(13)?,
                "durationMinutes": row.get::<_, Option<i64>>(14)?,
                "confirmationReference": row.get::<_, Option<String>>(15)?,
            }),
        ))
    })?;
    for row in rows {
        let (interaction_id, seg) = row?;
        map.entry(interaction_id).or_default().push(seg);
    }
    Ok(map)
}
