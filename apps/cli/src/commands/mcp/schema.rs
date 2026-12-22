//! MCP tool and resource schema definitions for `brain mcp`.

use serde_json::{json, Value};

pub(super) fn resource_definitions() -> Value {
    json!([
        {
            "uri": "brain://today",
            "name": "Today Snapshot",
            "description": "Actionable daily tasks, waiting items, recent interactions, latest daily brief, and brain health summary.",
            "mimeType": "application/json"
        },
        {
            "uri": "brain://projects",
            "name": "Active Projects",
            "description": "Active projects in Local Brain with status, summary, target date, and open task counts.",
            "mimeType": "application/json"
        },
        {
            "uri": "brain://health",
            "name": "Brain Health",
            "description": "Database size, record counts, source freshness watermarks, embedding coverage, duplicate notes, and stale tasks.",
            "mimeType": "application/json"
        }
    ])
}

/// The argument names a tool's input schema declares.
pub(super) fn argument_names(tool: &str) -> Vec<String> {
    tool_definitions()
        .as_array()
        .into_iter()
        .flatten()
        .find(|definition| definition["name"] == tool)
        .and_then(|definition| definition["inputSchema"]["properties"].as_object())
        .map(|properties| properties.keys().cloned().collect())
        .unwrap_or_default()
}

pub(super) fn tool_definitions() -> Value {
    // Opt in only when every mode is read-only. Semantic brain_retrieve can
    // download the embedding model and remove older models from the cache.
    let read_only = json!({ "readOnlyHint": true });
    json!([
        {
            "name": "brain_retrieve",
            "description": "Grounded chunk-level recall over universal content_chunks. Pass a query or structural filters (recordTypes, kinds, person, project, after, before).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query or topic keywords." },
                    "recordTypes": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Filter by record types (e.g. interaction, document, memory, ai_note, person, project, task)."
                    },
                    "kinds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Filter interaction-backed chunks by interaction kind (e.g. email, meeting, message, event)."
                    },
                    "person": { "type": "string", "description": "Filter to records linked to this person (ID, full name, preferred name, or email)." },
                    "project": { "type": "string", "description": "Filter to records linked to this project (ID or name)." },
                    "after": { "type": "string", "description": "Only records on/after this ISO timestamp or YYYY-MM-DD date." },
                    "before": { "type": "string", "description": "Only records on/before this ISO timestamp or YYYY-MM-DD date." },
                    "sort": { "type": "string", "enum": ["relevance", "recency"], "default": "relevance" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 },
                    "maxPerRecord": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Max chunks returned per distinct record (defaults to 1 when limit <= 10, else 2)." },
                    "lexicalOnly": { "type": "boolean", "default": false, "description": "Skip semantic vector search and run FTS5 lexical retrieval only." }
                }
            }
        },
        {
            "name": "brain_get_records",
            "annotations": read_only,
            "description": "Load bounded record text and cited chunks for record refs returned by brain_retrieve.",
            "inputSchema": {
                "type": "object",
                "required": ["records"],
                "properties": {
                    "records": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Record refs in kind:id format (e.g. interaction:01ABC, document:01XYZ)."
                    },
                    "chunkIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional chunk IDs to focus context around."
                    },
                    "maxCharsPerRecord": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 12000,
                        "default": 4000
                    }
                }
            }
        },
        {
            "name": "brain_search",
            "annotations": read_only,
            "description": "Quick navigational search across people, organizations, projects, tasks, documents, interactions, assets, and tags.",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "Search text or #tag-slug filter." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                }
            }
        },
        {
            "name": "brain_show",
            "annotations": read_only,
            "description": "Show detailed fields for a single Local Brain record by kind and ID (or name for person, organization, and project).",
            "inputSchema": {
                "type": "object",
                "required": ["kind", "id"],
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["person", "organization", "project", "task", "document", "interaction", "asset"]
                    },
                    "id": { "type": "string", "description": "Record ID, or case-insensitive name/prefix/substring for person, organization, or project." }
                }
            }
        },
        {
            "name": "brain_today",
            "annotations": read_only,
            "description": "Actionable daily snapshot: overdue/today/soon/waiting tasks, upcoming events, recent high-signal interactions (<= now), latest daily brief, and brain health summary.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "brain_calendar",
            "annotations": read_only,
            "description": "Chronological ascending events and meetings (live macOS EventKit when enabled and authorized, or SQLite database fallback) with location, start/end, CRM-resolved participants, summary/excerpt, and structured booking/lodging/flight metadata.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "after": { "type": "string", "description": "Start date (local day) or ISO timestamp. Defaults to today, or to 14 days before a past `before`." },
                    "before": { "type": "string", "description": "End date (local day, inclusive) or ISO timestamp. Defaults to 14 days after `after`." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 30 },
                    "query": { "type": "string", "description": "Optional substring filter across title, location, summary, details, and participants." },
                    "source": { "type": "string", "enum": ["auto", "live", "db"], "default": "auto", "description": "Calendar source: auto (live EventKit when enabled & authorized, else database), live (require EventKit), or db (SQLite only)." }
                }
            }
        },
        {
            "name": "brain_brief_get",
            "annotations": read_only,
            "description": "Fetch the latest or date-specific daily_brief AI note.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "date": { "type": "string", "description": "Optional YYYY-MM-DD date. Omit for latest brief." }
                }
            }
        },
        {
            "name": "brain_health",
            "annotations": read_only,
            "description": "Database health: byte size, entity counts, source freshness watermarks, embedding coverage, duplicate AI notes, stale tasks, and unresolved participants.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "brain_tasks_list",
            "annotations": read_only,
            "description": "List tasks cleanly with project and assignee names. Supports filtering by status, project, and staleness.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "description": "active (default), all, open, in_progress, waiting, blocked, done, or cancelled."
                    },
                    "project": { "type": "string", "description": "Filter by project ID or name." },
                    "staleDays": { "type": "integer", "minimum": 1, "description": "Only undated active tasks older than N days." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 }
                }
            }
        },
        {
            "name": "brain_tasks_add",
            "description": "Create a new task with optional description, status, priority, due/scheduled dates, project, typed links, and chunk evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "in_progress", "waiting", "blocked", "done", "cancelled"], "default": "open" },
                    "priority": { "type": "integer" },
                    "dueAt": { "type": "string" },
                    "scheduledFor": { "type": "string" },
                    "project": { "type": "string", "description": "Project ID or exact name." },
                    "links": { "type": "array", "items": { "type": "string" }, "description": "Typed links in kind:id format." },
                    "evidence": { "type": "array", "items": { "type": "string" }, "description": "Chunk evidence refs (record_type:id#0 or record_type:id~\"quote\")." }
                }
            }
        },
        {
            "name": "brain_tasks_update",
            "description": "Update an existing active task's fields, project, links, or evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "in_progress", "waiting", "blocked", "done", "cancelled"] },
                    "priority": { "type": "integer" },
                    "dueAt": { "type": "string" },
                    "scheduledFor": { "type": "string" },
                    "project": { "type": "string", "description": "Project ID or exact name." },
                    "links": { "type": "array", "items": { "type": "string" } },
                    "evidence": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "brain_tasks_complete",
            "description": "Mark an existing active task done with optional chunk evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "evidence": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "brain_remember",
            "description": "Store an atomic curated memory with optional confidence, typed links, and chunk evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["claim"],
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["fact", "preference", "decision", "commitment", "instruction", "risk", "idea"],
                        "default": "fact"
                    },
                    "claim": { "type": "string" },
                    "confidence": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "links": { "type": "array", "items": { "type": "string" } },
                    "evidence": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "brain_intro_paths",
            "annotations": read_only,
            "description": "Find ranked warm-intro paths from self to a target person or organization across explicit person relationships, small-group interactions, shared organizations, and shared projects.",
            "inputSchema": {
                "type": "object",
                "required": ["target"],
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "Target person or organization (ID, email, name, or person:<id> / organization:<id>)."
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["person", "organization"],
                        "description": "Optional target kind. Inferred from prefix or lookup when omitted."
                    },
                    "maxHops": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 3,
                        "default": 2,
                        "description": "Maximum hops from self (1 = direct, 2 = one connector, 3 = two connectors)."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "default": 10,
                        "description": "Maximum number of ranked paths to return."
                    }
                }
            }
        },
        {
            "name": "brain_add_relationship",
            "description": "Record or update an explicit person-to-person relationship (e.g. close_friend, friend, spouse, partner, family, cofounder, colleague, former_coworker, advisor, investor, mentor, reports_to, introduced_by, knows). Directed conventions: introduced_by (introduced -> introducer), reports_to (subordinate -> manager), advisor (advisor -> advisee), investor (investor -> founder), mentor (mentor -> mentee).",
            "inputSchema": {
                "type": "object",
                "required": ["from", "to", "kind"],
                "properties": {
                    "from": {
                        "type": "string",
                        "description": "Source person (person:<id>, ID, email, name, or 'self')."
                    },
                    "to": {
                        "type": "string",
                        "description": "Target person (person:<id>, ID, email, name, or 'self')."
                    },
                    "kind": {
                        "type": "string",
                        "description": "Relationship kind (normalized lowercase snake_case, e.g. close_friend, friend, cofounder, colleague, introduced_by)."
                    },
                    "direction": {
                        "type": "string",
                        "enum": ["undirected", "directed"],
                        "description": "Optional direction override. Defaults to directed for introduced_by/reports_to/mentor/advisor/investor, else undirected."
                    },
                    "strength": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 5,
                        "description": "Optional closeness override (1..5)."
                    },
                    "confidence": {
                        "type": "number",
                        "minimum": 0.0,
                        "maximum": 1.0,
                        "description": "Optional confidence (0.0..1.0)."
                    },
                    "startedOn": {
                        "type": "string",
                        "description": "Optional start date (YYYY-MM-DD)."
                    },
                    "endedOn": {
                        "type": "string",
                        "description": "Optional end date (YYYY-MM-DD)."
                    },
                    "notes": {
                        "type": "string",
                        "description": "Optional free-text notes about the relationship."
                    },
                    "source": {
                        "type": "string",
                        "description": "Optional upstream source slug."
                    },
                    "evidence": {
                        "type": "string",
                        "description": "Optional evidence ref (record_type:id, record_type:id#chunk, record_type:id~quote, or chunk:id)."
                    }
                }
            }
        }
    ])
}
