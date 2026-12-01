//! `brain remember` — add a hidden memory (atomic claim) with direct provenance
//! links to the records it is about. Memory, derived chunks, links, and
//! evidence refs commit in one transaction.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::links::{insert_chunks, insert_evidence_refs};
use crate::commands::{now_iso, EvidenceRef, LinkRef};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// Valid memory kinds accepted by the MCP `brain_remember` tool schema.
pub(crate) const VALID_MEMORY_KINDS: &[&str] = &[
    "fact",
    "preference",
    "decision",
    "commitment",
    "instruction",
    "risk",
    "idea",
];

pub struct RememberArgs<'a> {
    pub kind: &'a str,
    pub claim: &'a str,
    pub confidence: Option<f64>,
    pub links: Vec<LinkRef>,
    pub evidence: Vec<EvidenceRef>,
}

/// Core memory write shared by `brain remember` and MCP `brain_remember`.
/// Validates non-blank `claim` and optional `confidence`, inserts the memory
/// row, chunks it into `content_chunks` for immediate retrieval, and writes
/// `memory_links` + `evidence_refs` in one transaction.
pub(crate) fn remember_value(
    conn: &mut Connection,
    args: &RememberArgs<'_>,
) -> Result<Value, CliError> {
    let claim = args.claim.trim();
    if claim.is_empty() {
        return Err(CliError::Runtime("memory claim cannot be blank".into()));
    }
    let kind = args.kind.trim();
    if kind.is_empty() {
        return Err(CliError::Runtime("memory kind cannot be blank".into()));
    }
    if let Some(conf) = args.confidence {
        if !(0.0..=1.0).contains(&conf) {
            return Err(CliError::Runtime(
                "confidence must be between 0.0 and 1.0".into(),
            ));
        }
    }

    let id = new_id();
    let tx = conn.transaction()?;
    let created = now_iso(&tx)?;
    tx.execute(
        "INSERT INTO memories (id, kind, claim, confidence, valid_from)
         VALUES (?1,?2,?3,?4,?5)",
        params![&id, kind, claim, args.confidence, &created],
    )?;
    let chunk_count = insert_chunks(&tx, "memory", &id, claim)?;
    for link in &args.links {
        tx.execute(
            "INSERT INTO memory_links (id, memory_id, record_type, record_id) VALUES (?1,?2,?3,?4)",
            params![new_id(), &id, link.kind.as_str(), link.id],
        )?;
    }
    insert_evidence_refs(&tx, "memory", &id, &args.evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "memory",
        "id": id,
        "memoryKind": kind,
        "claim": claim,
        "confidence": args.confidence,
        "links": args.links.len(),
        "evidence": args.evidence.len(),
        "chunkCount": chunk_count,
    }))
}

pub fn remember(conn: &mut Connection, json: bool, args: RememberArgs) -> Result<(), CliError> {
    let created = remember_value(conn, &args)?;
    let id = created["id"].as_str().unwrap_or("");
    if json {
        print_json(&json!({
            "kind": "memory",
            "id": id,
            "links": args.links.len(),
            "evidence": args.evidence.len(),
        }))
    } else {
        println!("memory {id}");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remember_rejects_blank_claim_and_indexes_chunks() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let blank = remember_value(
            &mut conn,
            &RememberArgs {
                kind: "fact",
                claim: "   \n\t ",
                confidence: None,
                links: vec![],
                evidence: vec![],
            },
        );
        assert!(blank.is_err(), "blank claim must be rejected");

        let created = remember_value(
            &mut conn,
            &RememberArgs {
                kind: "preference",
                claim: "Prefers morning flights out of Austin",
                confidence: Some(0.9),
                links: vec![],
                evidence: vec![],
            },
        )
        .unwrap();
        let id = created["id"].as_str().unwrap();
        assert_eq!(created["chunkCount"], 1);

        let chunk_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM content_chunks WHERE record_type = 'memory' AND record_id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(chunk_count, 1);
    }
}
