//! Moves what points at a duplicate AI note onto the copy that is kept.

use rusqlite::{params, Connection, OptionalExtension};

use super::relations::{
    collapse_duplicate_row, move_relation, RelationSpec, ASSET_LINKS, EVIDENCE_REFS, MEMORY_LINKS,
    SUGGESTION_LINKS, TAGGINGS,
};
use crate::error::CliError;

const AI_NOTE_RECORD: &[(&str, &str)] = &[("record_type", "ai_note")];

/// What happened to the citations that involved a removed note.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NoteReferenceMerge {
    pub evidence_refs_moved: usize,
    pub evidence_refs_removed: usize,
}

/// Re-point citations, tags, and links from the duplicate note `from_id` to
/// `keep_id` so the duplicate can be deleted. Citations of the note's text move to
/// the kept note's byte-identical chunk. Returns `None`, having changed nothing,
/// when another record cites text the kept note does not have.
pub(crate) fn merge_ai_note_references(
    conn: &Connection,
    from_id: &str,
    keep_id: &str,
) -> Result<Option<NoteReferenceMerge>, CliError> {
    struct Citation {
        id: String,
        kept_chunk_id: Option<String>,
        own: bool,
    }
    let citations: Vec<Citation> = {
        let mut stmt = conn.prepare(
            "SELECT er.id,
                    (SELECT kept.id FROM content_chunks kept
                     WHERE kept.record_type = 'ai_note' AND kept.record_id = ?2
                       AND kept.text = cc.text
                     ORDER BY kept.chunk_index LIMIT 1),
                    er.subject_type = 'ai_note' AND er.subject_id = ?1
             FROM evidence_refs er
             JOIN content_chunks cc ON cc.id = er.chunk_id
             WHERE cc.record_type = 'ai_note' AND cc.record_id = ?1
             ORDER BY er.created_at, er.id",
        )?;
        let rows = stmt.query_map(params![from_id, keep_id], |row| {
            Ok(Citation {
                id: row.get(0)?,
                kept_chunk_id: row.get(1)?,
                own: row.get(2)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if citations
        .iter()
        .any(|citation| citation.kept_chunk_id.is_none() && !citation.own)
    {
        return Ok(None);
    }

    let mut stats = NoteReferenceMerge::default();
    for citation in &citations {
        let Some(chunk_id) = citation.kept_chunk_id.as_deref() else {
            stats.evidence_refs_removed += conn.execute(
                "DELETE FROM evidence_refs WHERE id = ?1",
                params![citation.id],
            )?;
            continue;
        };
        let twin: Option<String> = conn
            .query_row(
                "SELECT twin.id
                 FROM evidence_refs er
                 JOIN evidence_refs twin
                   ON twin.subject_type = er.subject_type
                  AND twin.subject_id = er.subject_id
                  AND twin.quote_start IS er.quote_start
                  AND twin.quote_end IS er.quote_end
                  AND twin.note IS er.note
                 WHERE er.id = ?1 AND twin.chunk_id = ?2
                 LIMIT 1",
                params![citation.id, chunk_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(twin) = twin {
            stats.evidence_refs_removed += collapse_duplicate_row(
                conn,
                EVIDENCE_REFS.table,
                EVIDENCE_REFS.fill_groups,
                &citation.id,
                &twin,
            )?;
        } else {
            let moved = conn.execute(
                "UPDATE evidence_refs SET chunk_id = ?2 WHERE id = ?1",
                params![citation.id, chunk_id],
            )?;
            // The note's own citations are counted once, when they change subject.
            if !citation.own {
                stats.evidence_refs_moved += moved;
            }
        }
    }

    let own_citations = move_relation(
        conn,
        &RelationSpec {
            filters: &[("subject_type", "ai_note")],
            ..EVIDENCE_REFS
        },
        from_id,
        keep_id,
    )?;
    stats.evidence_refs_moved += own_citations.moved;
    stats.evidence_refs_removed += own_citations.merged;

    for spec in [TAGGINGS, MEMORY_LINKS, ASSET_LINKS, SUGGESTION_LINKS] {
        move_relation(
            conn,
            &RelationSpec {
                filters: AI_NOTE_RECORD,
                ..spec
            },
            from_id,
            keep_id,
        )?;
    }
    for (table, type_col, id_col) in [
        ("external_identities", "entity_type", "entity_id"),
        ("ai_notes", "subject_type", "subject_id"),
        ("extracted_facts", "subject_type", "subject_id"),
        ("extracted_facts", "source_record_type", "source_record_id"),
        ("tasks", "source_record_type", "source_record_id"),
        ("content_chunks", "source_record_type", "source_record_id"),
    ] {
        conn.execute(
            &format!(
                "UPDATE {table} SET {id_col} = ?2 WHERE {type_col} = 'ai_note' AND {id_col} = ?1"
            ),
            params![from_id, keep_id],
        )?;
    }
    Ok(Some(stats))
}
