//! Collapses calendar rows imported more than once for the same event.

use std::collections::HashMap;

use serde_json::Value;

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
pub(super) fn dedupe_calendar_events(candidates: Vec<(Value, String)>, limit: usize) -> Vec<Value> {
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
