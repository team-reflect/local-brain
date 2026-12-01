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

pub(super) fn tool_definitions() -> Value {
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
            "description": "Actionable daily snapshot: overdue/today/soon/waiting tasks, upcoming events, recent high-signal interactions (<= now), latest daily brief, and brain health summary.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "brain_calendar",
            "description": "Chronological ascending events and meetings (live macOS EventKit when enabled and authorized, or SQLite database fallback) with location, start/end, CRM-resolved participants, summary/excerpt, and structured booking/lodging/flight metadata.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "after": { "type": "string", "description": "Start date or ISO timestamp (defaults to today)." },
                    "before": { "type": "string", "description": "End date or ISO timestamp (defaults to +14 days)." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 30 },
                    "query": { "type": "string", "description": "Optional substring filter across title, location, summary, details, and participants." },
                    "source": { "type": "string", "enum": ["auto", "live", "db"], "default": "auto", "description": "Calendar source: auto (live EventKit when enabled & authorized, else database), live (require EventKit), or db (SQLite only)." }
                }
            }
        },
        {
            "name": "brain_brief_get",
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
            "description": "Database health: byte size, entity counts, source freshness watermarks, embedding coverage, duplicate AI notes, stale tasks, and unresolved participants.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "brain_tasks_list",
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
        }
    ])
}
