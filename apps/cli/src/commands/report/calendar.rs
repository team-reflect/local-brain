//! Chronological calendar/event queries, structured booking/lodging/flight
//! hydration, and overlapping calendar-event deduplication (`brain calendar`
//! and `upcomingEvents` in `brain today`).

use std::collections::HashMap;

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection};
use serde_json::{json, Value};

use super::{
    clip_text, interaction_excerpts_batch, interaction_participants_batch, soon_cutoff,
    INTERACTION_EXCERPT_CHARS,
};
use crate::commands::{inclusive_upper_bound, to_like_pattern_lower, today};
use crate::error::CliError;
use crate::output::print_json;

#[derive(Default)]
pub struct CalendarArgs<'a> {
    pub after: Option<&'a str>,
    pub before: Option<&'a str>,
    pub limit: usize,
    pub query: Option<&'a str>,
}

fn normalized_calendar_dedupe_key(
    occurred_at: Option<&str>,
    title: Option<&str>,
) -> Option<(String, String)> {
    let occurred = occurred_at?.trim();
    if occurred.is_empty() {
        return None;
    }
    let time_key: String = occurred.chars().take(16).collect();
    let raw_title = title?.trim().to_lowercase();
    let stripped = raw_title
        .strip_prefix("calendar:")
        .map(str::trim)
        .unwrap_or(raw_title.as_str());
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    Some((time_key, collapsed))
}

fn has_non_empty_str(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn has_non_empty_array(value: &Value) -> bool {
    value.as_array().is_some_and(|a| !a.is_empty())
}

fn calendar_event_richness(event: &Value) -> usize {
    let mut score = 0usize;
    if !event["eventDetails"].is_null() || event["eventSubtype"].as_str().is_some() {
        score += 10;
    }
    if !event["booking"].is_null() || event["confirmationCode"].as_str().is_some() {
        score += 10;
    }
    if !event["lodgingStay"].is_null() {
        score += 10;
    }
    if has_non_empty_array(&event["flightSegments"]) {
        score += 10;
    }
    if has_non_empty_str(&event["location"]) {
        score += 3;
    }
    if has_non_empty_str(&event["endedAt"]) {
        score += 2;
    }
    if has_non_empty_str(&event["summary"]) {
        score += 2;
    }
    if has_non_empty_str(&event["excerpt"]) {
        score += 2;
    }
    if has_non_empty_array(&event["participants"]) {
        score += 2;
    }
    if has_non_empty_str(&event["originalUrl"]) {
        score += 1;
    }
    score
}

fn has_calendar_title_prefix(title: Option<&str>) -> bool {
    title
        .map(|t| t.trim().to_lowercase().starts_with("calendar:"))
        .unwrap_or(false)
}

/// Deduplicate overlapping calendar events sharing the same normalized
/// `(occurred_at[..16], strip_prefix("calendar:", lower(title)))` key, keeping
/// the richer (and on tie, newer) row while preserving chronological order.
fn dedupe_calendar_events(candidates: Vec<(Value, String)>, limit: usize) -> Vec<Value> {
    struct Winner {
        index: usize,
        richness: usize,
        updated_at: String,
        clean_title: bool,
        value: Value,
    }

    let mut winners: Vec<Option<Winner>> = Vec::with_capacity(candidates.len());
    let mut by_key: HashMap<(String, String), usize> = HashMap::new();

    for (value, updated_at) in candidates {
        let key =
            normalized_calendar_dedupe_key(value["occurredAt"].as_str(), value["title"].as_str());
        let richness = calendar_event_richness(&value);
        let clean_title = !has_calendar_title_prefix(value["title"].as_str());
        if let Some(dedupe_key) = key {
            if let Some(&slot) = by_key.get(&dedupe_key) {
                if let Some(existing) = winners[slot].as_ref() {
                    let candidate_rank = (richness, updated_at.as_str(), clean_title);
                    let existing_rank = (
                        existing.richness,
                        existing.updated_at.as_str(),
                        existing.clean_title,
                    );
                    if candidate_rank > existing_rank {
                        winners[slot] = Some(Winner {
                            index: existing.index,
                            richness,
                            updated_at,
                            clean_title,
                            value,
                        });
                    }
                }
                continue;
            }
            let slot = winners.len();
            by_key.insert(dedupe_key, slot);
            winners.push(Some(Winner {
                index: slot,
                richness,
                updated_at,
                clean_title,
                value,
            }));
        } else {
            let slot = winners.len();
            winners.push(Some(Winner {
                index: slot,
                richness,
                updated_at,
                clean_title,
                value,
            }));
        }
    }

    let mut ordered: Vec<Winner> = winners.into_iter().flatten().collect();
    ordered.sort_by_key(|w| w.index);
    ordered.into_iter().take(limit).map(|w| w.value).collect()
}

/// Upcoming events/meetings over the next 14 days for `brain today`.
pub(super) fn upcoming_events(conn: &Connection, limit: i64) -> Result<Vec<Value>, CliError> {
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
    let mut stmt = conn.prepare(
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
           AND i.occurred_at >= date('now')
           AND i.occurred_at <= date('now', '+14 days') || 'T23:59:59.999Z'
         ORDER BY i.occurred_at ASC, i.id ASC
         LIMIT ?1",
    )?;
    let rows = stmt
        .query_map(params![fetch_limit], |row| {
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

/// Chronological ascending calendar/events payload shared by `brain calendar`
/// and `brain_calendar` MCP.
pub fn calendar_value(conn: &Connection, args: CalendarArgs<'_>) -> Result<Value, CliError> {
    let after = match args.after.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v.to_string(),
        None => today(conn)?,
    };
    let before = match args.before.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v.to_string(),
        None => soon_cutoff(conn, 14)?,
    };
    let before_bound = inclusive_upper_bound(&before);
    let limit = if args.limit == 0 { 30 } else { args.limit };
    let query = args.query.map(str::trim).filter(|s| !s.is_empty());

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

    let mut sql = String::from(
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
           AND i.occurred_at >= ?
           AND i.occurred_at <= ?",
    );
    let mut query_params = vec![SqlValue::from(after.clone()), SqlValue::from(before_bound)];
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
    sql.push_str(" ORDER BY i.occurred_at ASC, i.id ASC LIMIT ?");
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
        let excerpt_text = match chunks_by_id.remove(&row.id) {
            Some(chunks) if !chunks.is_empty() => Some(chunks.join("\n\n")),
            _ => row.body_preview,
        };
        let excerpt = clip_text(excerpt_text, INTERACTION_EXCERPT_CHARS);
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

    let events = dedupe_calendar_events(candidates, limit);
    Ok(json!({
        "after": after,
        "before": before,
        "query": query,
        "count": events.len(),
        "events": events,
    }))
}

/// CLI entrypoint for `brain calendar`.
pub fn calendar(
    conn: &Connection,
    json_output: bool,
    args: CalendarArgs<'_>,
) -> Result<(), CliError> {
    let value = calendar_value(conn, args)?;
    if json_output {
        return print_json(&value);
    }
    let Some(events) = value["events"].as_array() else {
        println!("(no events)");
        return Ok(());
    };
    if events.is_empty() {
        println!("(no events)");
        return Ok(());
    }
    for event in events {
        let when = event["occurredAt"].as_str().unwrap_or("");
        let kind = event["kind"].as_str().unwrap_or("");
        let title = event["title"].as_str().unwrap_or("(untitled)");
        let loc = event["location"].as_str().unwrap_or("");
        if loc.is_empty() {
            println!("{when}  [{kind}]  {title}");
        } else {
            println!("{when}  [{kind}]  {title}  @ {loc}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::report::daily_brief_value;

    #[test]
    fn calendar_and_upcoming_events_deduplicate_overlapping_calendar_prefixed_rows() {
        let conn = brain_schema::open_in_memory().unwrap();
        // Put the duplicate pair 3 days from now so BOTH `calendar_value` and
        // `daily_brief_value()["upcomingEvents"]` include it.
        let when_day: String = conn
            .query_row("SELECT date('now', '+3 days')", [], |r| r.get(0))
            .unwrap();
        let occurred_a = format!("{when_day}T18:55:00Z");
        let occurred_b = format!("{when_day}T18:55:30Z");

        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, updated_at)
             VALUES ('ev-bare', 'event', 'Calendar: AUS-LHR, British Airways BA190', ?1, '2026-11-01T10:00:00Z')",
            params![occurred_a],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, location, summary, updated_at)
             VALUES ('ev-rich', 'event', 'AUS-LHR, British Airways BA190', ?1, 'AUS Terminal 1', 'Direct flight to London Heathrow', '2026-11-28T10:00:00Z')",
            params![occurred_b],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_bookings (interaction_id, booking_type, confirmation_reference)
             VALUES ('ev-rich', 'flight', 'BA190XYZ')",
            [],
        )
        .unwrap();
        // Distinct event on the same day must remain untouched.
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, updated_at)
             VALUES ('ev-dinner', 'event', 'Dinner at Dishoom', ?1, '2026-11-28T12:00:00Z')",
            params![format!("{when_day}T20:00:00Z")],
        )
        .unwrap();

        let cal = calendar_value(
            &conn,
            CalendarArgs {
                after: Some(&when_day),
                before: Some(&when_day),
                limit: 10,
                query: None,
            },
        )
        .unwrap();
        assert_eq!(cal["count"], 2);
        assert_eq!(cal["events"][0]["id"], "ev-rich");
        assert_eq!(cal["events"][0]["confirmationCode"], "BA190XYZ");
        assert_eq!(cal["events"][1]["id"], "ev-dinner");

        let brief = daily_brief_value(&conn, None).unwrap();
        let upcoming = brief["upcomingEvents"].as_array().unwrap();
        assert_eq!(upcoming.len(), 2);
        assert_eq!(upcoming[0]["id"], "ev-rich");
        assert_eq!(upcoming[1]["id"], "ev-dinner");
    }
}
