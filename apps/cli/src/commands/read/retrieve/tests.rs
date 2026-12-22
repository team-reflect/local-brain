use std::collections::HashSet;

use brain_embed::{apply_chunks, EmbedError, EmbeddedChunk, TextEmbedder, MODEL_ID, VECTOR_DIM};
use rusqlite::{params, Connection};

use super::ranking::{fuse_rrf, normalized_evidence_text};
use super::scope::retrieval_filter;
use super::semantic::retrieve_semantic;
use super::{retrieve_outcome, RetrieveArgs, RetrievedChunkRow};

struct FixedQueryEmbedder {
    vector: Result<Vec<f32>, String>,
}

impl TextEmbedder for FixedQueryEmbedder {
    fn embed_document(&mut self, _text: &str) -> Result<Vec<f32>, EmbedError> {
        Err(EmbedError::Model(
            "retrieve must call embed_query, not embed_document".into(),
        ))
    }

    fn embed_query(&mut self, _text: &str) -> Result<Vec<f32>, EmbedError> {
        match &self.vector {
            Ok(vec) => Ok(vec.clone()),
            Err(msg) => Err(EmbedError::Model(msg.clone())),
        }
    }
}

fn basis(axis: usize) -> Vec<f32> {
    let mut v = vec![0.0f32; VECTOR_DIM];
    v[axis] = 1.0;
    v
}

struct SeedInteraction<'a> {
    interaction_id: &'a str,
    kind: &'a str,
    title: &'a str,
    occurred_at: &'a str,
    chunk_id: &'a str,
    text: &'a str,
    vector: Vec<f32>,
}

fn seed_interaction_chunk(conn: &Connection, seed: SeedInteraction<'_>) {
    let hash = crate::text::content_hash(seed.text);
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            seed.interaction_id,
            seed.kind,
            seed.title,
            seed.occurred_at,
            seed.text
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks
         (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES (?1, 'interaction', ?2, 0, ?3, ?4)",
        params![seed.chunk_id, seed.interaction_id, seed.text, hash],
    )
    .unwrap();
    apply_chunks(
        conn,
        &[EmbeddedChunk {
            chunk_id: seed.chunk_id.into(),
            content_hash: hash,
            model_id: MODEL_ID.into(),
            vector: seed.vector,
        }],
    )
    .unwrap();
}

#[test]
fn hybrid_retrieve_fuses_fts_and_vec0_with_filters_and_dedupe() {
    let conn = brain_schema::open_in_memory().unwrap();
    // Matches both lexically ("revenue") and semantically (axis 0).
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-both",
            kind: "meeting",
            title: "Board sync",
            occurred_at: "2026-06-15T10:00:00Z",
            chunk_id: "c-both",
            text: "Quarterly revenue accelerated across enterprise accounts.",
            vector: basis(0),
        },
    );
    // Semantic-only match (no "revenue" keyword, but identical vector axis 0).
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-sem",
            kind: "email",
            title: "Finance digest",
            occurred_at: "2026-06-18T10:00:00Z",
            chunk_id: "c-sem",
            text: "Annual recurring bookings and top-line sales beat forecast.",
            vector: basis(0),
        },
    );
    // Near-duplicate normalized text of `c-sem` under a different chunk id.
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-dup",
            kind: "email",
            title: "Finance digest fwd",
            occurred_at: "2026-06-19T10:00:00Z",
            chunk_id: "c-dup",
            text: "  ANNUAL   recurring bookings and top-line sales beat forecast. ",
            vector: basis(0),
        },
    );
    // Lexical-only match (orthogonal vector axis 1 -> excluded by cosine cutoff).
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-lex",
            kind: "meeting",
            title: "Old revenue note",
            occurred_at: "2025-01-01T10:00:00Z",
            chunk_id: "c-lex",
            text: "Legacy revenue recognition worksheet.",
            vector: basis(1),
        },
    );

    let mut embedder = FixedQueryEmbedder {
        vector: Ok(basis(0)),
    };

    let outcome = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("revenue"),
            sort: "relevance",
            limit: 10,
            ..Default::default()
        },
        Some(&mut embedder),
        false,
    )
    .unwrap();
    assert_eq!(outcome.mode, "hybrid");
    assert!(outcome.semantic_available);
    let ids: Vec<&str> = outcome.hits.iter().map(|h| h.chunk_id.as_str()).collect();
    // `c-both` gets RRF contributions from BOTH lists so it ranks #1.
    assert_eq!(ids[0], "c-both");
    // Semantic-only `c-sem` (or `c-dup`) is included, and the normalized-text duplicate is dropped.
    assert_eq!(
        ids.iter()
            .filter(|id| **id == "c-sem" || **id == "c-dup")
            .count(),
        1,
        "normalized duplicate text must be deduplicated"
    );
    assert!(ids.contains(&"c-lex"));
    // Preserves FTS5 highlighted snippet for dual-matched chunk.
    assert!(outcome.hits[0].snippet.contains('['));

    // Respects `--kind email` and `--after 2026-06-01` across both legs.
    let filtered = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("revenue"),
            kinds: vec!["email"],
            after: Some("2026-06-01"),
            sort: "relevance",
            limit: 10,
            ..Default::default()
        },
        Some(&mut embedder),
        false,
    )
    .unwrap();
    assert_eq!(filtered.mode, "hybrid");
    assert!(filtered.semantic_available);
    assert_eq!(filtered.hits.len(), 1);
    assert!(filtered.hits[0].chunk_id == "c-sem" || filtered.hits[0].chunk_id == "c-dup");

    // `--lexical-only` skips semantic even when embeddings are present.
    let lex_only = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("revenue"),
            sort: "relevance",
            limit: 10,
            lexical_only: true,
            ..Default::default()
        },
        Some(&mut embedder),
        false,
    )
    .unwrap();
    assert_eq!(lex_only.mode, "lexical");
    assert!(!lex_only.semantic_available);
    assert!(!lex_only.hits.iter().any(|h| h.chunk_id == "c-sem"));

    // `--sort recency` stays lexical so chronological ordering is preserved.
    let recency = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("revenue"),
            sort: "recency",
            limit: 10,
            ..Default::default()
        },
        Some(&mut embedder),
        false,
    )
    .unwrap();
    assert_eq!(recency.mode, "lexical");
    assert!(!recency.semantic_available);
}

#[test]
fn hybrid_retrieve_falls_back_gracefully_when_embedder_fails() {
    let conn = brain_schema::open_in_memory().unwrap();
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-1",
            kind: "note",
            title: "Launch plan",
            occurred_at: "2026-06-15T10:00:00Z",
            chunk_id: "c-1",
            text: "Northwind launch checklist and owners.",
            vector: basis(0),
        },
    );

    let mut broken = FixedQueryEmbedder {
        vector: Err("simulated model load failure".into()),
    };
    let outcome = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("Northwind"),
            sort: "relevance",
            limit: 10,
            ..Default::default()
        },
        Some(&mut broken),
        false,
    )
    .unwrap();
    assert_eq!(outcome.mode, "lexical");
    assert!(!outcome.semantic_available);
    assert_eq!(outcome.hits.len(), 1);
    assert_eq!(outcome.hits[0].chunk_id, "c-1");
}

#[test]
fn normalized_evidence_text_and_rrf_dedupe_collapse_equivalent_passages() {
    assert_eq!(
        normalized_evidence_text("  Hello\t\nWORLD  "),
        "hello world"
    );
    let mk = |id: &str, text: &str, lex: f64| RetrievedChunkRow {
        chunk_id: id.into(),
        text: text.into(),
        content_hash: None,
        snippet: text.into(),
        record_type: "document".into(),
        record_id: id.into(),
        record_title: Some(id.into()),
        record_date: None,
        record_day: None,
        chunk_index: 0,
        score: lex,
        lexical_score: lex,
    };
    let fused = fuse_rrf(
        vec![mk("c1", "Quoted Block", 0.9)],
        vec![
            mk("c2", "  quoted   block ", 0.0),
            mk("c3", "Distinct", 0.0),
        ],
        5,
        1,
    );
    let ids: Vec<&str> = fused.iter().map(|h| h.chunk_id.as_str()).collect();
    assert_eq!(ids, vec!["c1", "c3"]);
}

#[test]
fn quote_normalized_dedupe_and_per_record_diversity_cap() {
    assert_eq!(
        normalized_evidence_text(">>>> *dimensions* of the _kitchen_"),
        normalized_evidence_text(">>>>>>>>>> dimensions of the kitchen")
    );

    let conn = brain_schema::open_in_memory().unwrap();
    // One email with 4 distinct chunks mentioning "dimensions", plus 2 other records.
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
         VALUES ('i-multi', 'email', 'Floor plan', '2026-06-15T10:00:00Z', 'multi')",
        [],
    )
    .unwrap();
    for (idx, text) in [
        "Kitchen dimensions are 12x18 feet.",
        "Living room dimensions are 20x22 feet.",
        ">>>> Kitchen dimensions are 12x18 feet.",
        ">>>>>>>>>> *Kitchen* _dimensions_ are 12x18 feet.",
    ]
    .iter()
    .enumerate()
    {
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES (?1, 'interaction', 'i-multi', ?2, ?3, ?4)",
            params![
                format!("cm-{idx}"),
                idx as i64,
                text,
                crate::text::content_hash(text)
            ],
        )
        .unwrap();
    }
    for (id, title, text) in [
        ("i-other-1", "ADU spec", "ADU patio dimensions approved."),
        (
            "i-other-2",
            "Garage spec",
            "Garage ceiling dimensions confirmed.",
        ),
    ] {
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
             VALUES (?1, 'email', ?2, '2026-06-14T10:00:00Z', ?3)",
            params![id, title, text],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES (?1, 'interaction', ?2, 0, ?3, ?4)",
            params![
                format!("c-{id}"),
                id,
                text,
                crate::text::content_hash(text)
            ],
        )
        .unwrap();
    }

    // Default for limit <= 10 is max_per_record = 1 -> 3 distinct records, never multiple copies of i-multi.
    let top5 = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("dimensions"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert_eq!(top5.hits.len(), 3);
    let multi_count = top5
        .hits
        .iter()
        .filter(|h| h.record_id == "i-multi")
        .count();
    assert_eq!(multi_count, 1, "limit<=10 must cap at 1 chunk per record");

    // Explicit max_per_record = 2 allows 2 distinct non-quote-duplicate chunks from i-multi
    // while still collapsing the >>>> / >>>>>>>>>> quote duplicates.
    let capped2 = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("dimensions"),
            sort: "relevance",
            limit: 5,
            max_per_record: Some(2),
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert_eq!(capped2.hits.len(), 4);
    assert_eq!(
        capped2
            .hits
            .iter()
            .filter(|h| h.record_id == "i-multi")
            .count(),
        2
    );
}

#[test]
fn relaxed_or_fallback_and_title_boost_handle_multiword_personal_queries() {
    let conn = brain_schema::open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
         VALUES ('i-alice', 'message', 'WhatsApp: Alice Wyatt', '2026-06-19T10:00:00Z', 'Hurlingham membership form is ready.'),
                ('i-noise', 'email', 'London club newsletter', '2026-06-20T10:00:00Z', 'General Hurlingham summer schedule updates.')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('c-alice', 'interaction', 'i-alice', 0, 'Hurlingham membership form is ready.', 'ha'),
                ('c-noise', 'interaction', 'i-noise', 0, 'General Hurlingham summer schedule updates.', 'hn')",
        [],
    )
    .unwrap();

    let outcome = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("what did Alice text me about Hurlingham"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert!(!outcome.hits.is_empty());
    assert_eq!(
        outcome.hits[0].record_id, "i-alice",
        "title match on Alice + body match on Hurlingham must rank #1"
    );

    // 3 content terms ("alice", "hurlingham", "membership") with limit = 1:
    // single-term noise ("i-noise" only matches "hurlingham") is filtered out
    // because multi-term candidates already satisfy `limit`.
    let three_term = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("find email about Alice Hurlingham membership"),
            sort: "relevance",
            limit: 1,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert_eq!(three_term.hits.len(), 1);
    assert_eq!(three_term.hits[0].record_id, "i-alice");
}

#[test]
fn person_and_project_filters_apply_across_lexical_semantic_and_browse_paths() {
    let conn = brain_schema::open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name, preferred_name, primary_email)
         VALUES ('p-alice', 'Alice Wyatt', 'Ali', 'alice@example.com'),
                ('p-bob', 'Bob Stone', NULL, 'bob@example.com')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO projects (id, name, status)
         VALUES ('pr-house', 'House Renovation', 'active'),
                ('pr-work', 'Picardo Launch', 'active')",
        [],
    )
    .unwrap();

    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-alice-house",
            kind: "email",
            title: "Tile quotes",
            occurred_at: "2026-06-18T10:00:00Z",
            chunk_id: "c-ah",
            text: "Bathroom tile quote arrived from the contractor.",
            vector: basis(0),
        },
    );
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-bob-work",
            kind: "email",
            title: "Lab quotes",
            occurred_at: "2026-06-19T10:00:00Z",
            chunk_id: "c-bw",
            text: "Laboratory equipment quote arrived from vendor.",
            vector: basis(0),
        },
    );
    conn.execute(
        "INSERT INTO interaction_participants (id, interaction_id, person_id, role)
         VALUES ('ip1', 'i-alice-house', 'p-alice', 'from'),
                ('ip2', 'i-bob-work', 'p-bob', 'from')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO project_interactions (id, project_id, interaction_id)
         VALUES ('pi1', 'pr-house', 'i-alice-house'),
                ('pi2', 'pr-work', 'i-bob-work')",
        [],
    )
    .unwrap();

    let mut embedder = FixedQueryEmbedder {
        vector: Ok(basis(0)),
    };

    // Hybrid (lexical + semantic exact scoped) filtered by --person "Alice Wyatt"
    let by_person_hybrid = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("quote"),
            person: Some("alice wyatt"),
            sort: "relevance",
            limit: 5,
            ..Default::default()
        },
        Some(&mut embedder),
        false,
    )
    .unwrap();
    assert_eq!(by_person_hybrid.mode, "hybrid");
    assert_eq!(by_person_hybrid.hits.len(), 1);
    assert_eq!(by_person_hybrid.hits[0].record_id, "i-alice-house");

    // Lexical filtered by --project "House Renovation"
    let by_project_lex = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("quote"),
            project: Some("House Renovation"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert_eq!(by_project_lex.hits.len(), 1);
    assert_eq!(by_project_lex.hits[0].record_id, "i-alice-house");

    // Browse mode (no query) filtered by --person "alice@example.com"
    let by_person_browse = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: None,
            person: Some("alice@example.com"),
            sort: "recency",
            limit: 5,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert_eq!(by_person_browse.mode, "browse");
    assert_eq!(by_person_browse.hits.len(), 1);
    assert_eq!(by_person_browse.hits[0].record_id, "i-alice-house");
}

#[test]
fn idf_weighted_relaxed_or_ranks_rare_terms_above_frequent_terms() {
    let conn = brain_schema::open_in_memory().unwrap();

    // Seed 12 recent `friend_crm_membership` facts with ZERO "Hurlingham".
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p-member', 'Member Contact')",
        [],
    )
    .unwrap();
    for idx in 0..12 {
        let fid = format!("f-crm-{idx}");
        let text = format!("Contact {idx} has active membership in Friend CRM.");
        conn.execute(
            "INSERT INTO extracted_facts (id, subject_type, subject_id, key, value_text, observed_at, updated_at)
             VALUES (?1, 'person', 'p-member', 'friend_crm_membership', ?2, '2026-11-29T10:00:00Z', '2026-11-29T10:00:00Z')",
            params![fid, text],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES (?1, 'extracted_fact', ?2, 0, ?3, ?4)",
            params![
                format!("cf-{idx}"),
                fid,
                text,
                crate::text::content_hash(&text)
            ],
        )
        .unwrap();
    }
    // Seed 1 older interaction mentioning rare "Hurlingham" (without the word "membership").
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
         VALUES ('i-hurlingham', 'email', 'Club application', '2026-04-01T10:00:00Z', 'Hurlingham Club reference 88421 confirmed by committee.')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('c-hurlingham', 'interaction', 'i-hurlingham', 0, 'Hurlingham Club reference 88421 confirmed by committee.', 'hh')",
        [],
    )
    .unwrap();

    let hurlingham = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("Hurlingham membership number"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert!(!hurlingham.hits.is_empty());
    assert_eq!(
        hurlingham.hits[0].record_id, "i-hurlingham",
        "rare 'Hurlingham' must rank #1 over frequent friend_crm_membership facts"
    );

    // Seed 12 recent `excess-renewal` documents matching BOTH "renewal" and "document",
    // plus 1 older document matching rare "passport".
    for idx in 0..12 {
        let did = format!("d-renewal-{idx}");
        let title = format!("excess-renewal-{idx}.pdf");
        let text = format!("Insurance excess renewal policy document number {idx}.");
        conn.execute(
            "INSERT INTO documents (id, title, body_text, updated_at)
             VALUES (?1, ?2, ?3, '2026-11-29T10:00:00Z')",
            params![did, title, text],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES (?1, 'document', ?2, 0, ?3, ?4)",
            params![
                format!("cd-ren-{idx}"),
                did,
                text,
                crate::text::content_hash(&text)
            ],
        )
        .unwrap();
    }
    conn.execute(
        "INSERT INTO documents (id, title, body_text, updated_at)
         VALUES ('d-passport', 'UK ID scan', 'British passport expires May 2031.', '2025-12-01T10:00:00Z')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('c-passport', 'document', 'd-passport', 0, 'British passport expires May 2031.', 'hp')",
        [],
    )
    .unwrap();

    let passport = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("passport renewal or travel document"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert!(!passport.hits.is_empty());
    assert_eq!(
        passport.hits[0].record_id, "d-passport",
        "rare 'passport' must rank #1 over frequent excess-renewal PDFs"
    );
}

#[test]
fn person_filter_falls_back_to_unpromoted_interaction_participants() {
    let conn = brain_schema::open_in_memory().unwrap();

    // "Robyn" is NOT in `people` — only in `interaction_participants`.
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
         VALUES ('i-robyn', 'email', 'Shared doc', '2026-11-10T10:00:00Z', 'Here is the Google Docs link for Q4.'),
                ('i-other', 'email', 'Other doc', '2026-11-11T10:00:00Z', 'Another Google Docs link for Q4.')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('c-robyn', 'interaction', 'i-robyn', 0, 'Here is the Google Docs link for Q4.', 'hr'),
                ('c-other', 'interaction', 'i-other', 0, 'Another Google Docs link for Q4.', 'ho')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_participants (id, interaction_id, person_id, display_name, handle, role)
         VALUES ('ip-robyn', 'i-robyn', NULL, 'Robyn', 'robyn@studio.test', 'from'),
                ('ip-other', 'i-other', NULL, 'Jordan', 'jordan@other.test', 'from')",
        [],
    )
    .unwrap();

    // Query by display_name when no `people` row exists.
    let by_name = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("Google Docs"),
            person: Some("Robyn"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert_eq!(by_name.hits.len(), 1);
    assert_eq!(by_name.hits[0].record_id, "i-robyn");

    // Query by handle when no `people` row exists.
    let by_handle = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("Google Docs"),
            person: Some("robyn@studio.test"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert_eq!(by_handle.hits.len(), 1);
    assert_eq!(by_handle.hits[0].record_id, "i-robyn");

    // Also when a `people` row DOES exist, match BOTH linked rows and
    // unresolved participant rows sharing the same display_name/handle.
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p-sam', 'Sam Park')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
         VALUES ('i-sam-linked', 'email', 'Linked', '2026-11-12T10:00:00Z', 'Budget sheet attached.'),
                ('i-sam-unlinked', 'message', 'Unlinked', '2026-11-13T10:00:00Z', 'Budget sheet updated.')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('c-sl', 'interaction', 'i-sam-linked', 0, 'Budget sheet attached.', 'hsl'),
                ('c-su', 'interaction', 'i-sam-unlinked', 0, 'Budget sheet updated.', 'hsu')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_participants (id, interaction_id, person_id, display_name, role)
         VALUES ('ip-sl', 'i-sam-linked', 'p-sam', 'Sam Park', 'from'),
                ('ip-su', 'i-sam-unlinked', NULL, 'Sam Park', 'from')",
        [],
    )
    .unwrap();

    let sam_hits = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("Budget sheet"),
            person: Some("Sam Park"),
            sort: "relevance",
            limit: 5,
            lexical_only: true,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    let ids: HashSet<&str> = sam_hits.hits.iter().map(|h| h.record_id.as_str()).collect();
    assert!(ids.contains("i-sam-linked"));
    assert!(ids.contains("i-sam-unlinked"));

    // Nonexistent person short-circuits cleanly to 0 hits.
    let missing = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("Google Docs"),
            person: Some("Definitely Nobody"),
            sort: "relevance",
            limit: 5,
            ..Default::default()
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap();
    assert!(missing.hits.is_empty());
}

#[test]
fn scoped_exact_semantic_scores_unpromoted_participant_and_combined_person_project() {
    let conn = brain_schema::open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO projects (id, name, status) VALUES ('pr-nz', 'New Zealand Trip', 'active')",
        [],
    )
    .unwrap();

    // Semantic-only hit for unpromoted participant Robyn inside project New Zealand Trip.
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-robyn-nz",
            kind: "message",
            title: "WhatsApp: New Zealand",
            occurred_at: "2026-01-10T10:00:00Z",
            chunk_id: "c-robyn-nz",
            text: "Shared itinerary spreadsheet URL for Queenstown flights.",
            vector: basis(0),
        },
    );
    // Semantic hit for Robyn outside the project.
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-robyn-other",
            kind: "message",
            title: "WhatsApp: Weekend",
            occurred_at: "2026-01-11T10:00:00Z",
            chunk_id: "c-robyn-other",
            text: "Shared restaurant reservation link.",
            vector: basis(0),
        },
    );
    // Orthogonal vector for Robyn inside the project (excluded by cosine cutoff).
    seed_interaction_chunk(
        &conn,
        SeedInteraction {
            interaction_id: "i-robyn-far",
            kind: "message",
            title: "WhatsApp: Packing",
            occurred_at: "2026-01-12T10:00:00Z",
            chunk_id: "c-robyn-far",
            text: "Rain jackets and hiking boots.",
            vector: basis(1),
        },
    );
    conn.execute(
        "INSERT INTO interaction_participants (id, interaction_id, person_id, display_name, role)
         VALUES ('ip-r1', 'i-robyn-nz', NULL, 'Robyn', 'from'),
                ('ip-r2', 'i-robyn-other', NULL, 'Robyn', 'from'),
                ('ip-r3', 'i-robyn-far', NULL, 'Robyn', 'from')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO project_interactions (id, project_id, interaction_id)
         VALUES ('pi-r1', 'pr-nz', 'i-robyn-nz'),
                ('pi-r3', 'pr-nz', 'i-robyn-far')",
        [],
    )
    .unwrap();

    let mut embedder = FixedQueryEmbedder {
        vector: Ok(basis(0)),
    };

    let outcome = retrieve_outcome(
        &conn,
        RetrieveArgs {
            query: Some("Google Docs link"),
            person: Some("Robyn"),
            project: Some("New Zealand Trip"),
            sort: "relevance",
            limit: 5,
            ..Default::default()
        },
        Some(&mut embedder),
        false,
    )
    .unwrap();
    assert_eq!(outcome.mode, "hybrid");
    assert!(outcome.semantic_available);
    assert_eq!(outcome.hits.len(), 1);
    assert_eq!(outcome.hits[0].record_id, "i-robyn-nz");
}

#[test]
fn semantic_leg_ranks_by_cosine_and_excludes_stale_hashes_and_other_models() {
    let conn = brain_schema::open_in_memory().unwrap();
    let mut near = basis(0);
    near[0] = 0.9;
    near[1] = 0.2;
    for (id, text, vector) in [
        ("exact", "Exact match chunk", basis(0)),
        ("near", "Near match chunk", near),
        ("far", "Orthogonal noise chunk", basis(1)),
        ("stale", "Text edited after embedding", basis(0)),
    ] {
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: id,
                kind: "email",
                title: id,
                occurred_at: "2026-06-15T10:00:00Z",
                chunk_id: id,
                text,
                vector,
            },
        );
    }
    conn.execute(
        "UPDATE content_chunks SET content_hash = 'h-stale-v2' WHERE id = 'stale'",
        [],
    )
    .unwrap();

    // A visible chunk whose only vector came from a different model.
    let other_text = "Other model chunk";
    let other_hash = crate::text::content_hash(other_text);
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
         VALUES ('other', 'email', 'other', '2026-06-15T10:00:00Z', ?1)",
        params![other_text],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks
         (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('other', 'interaction', 'other', 0, ?1, ?2)",
        params![other_text, other_hash],
    )
    .unwrap();
    apply_chunks(
        &conn,
        &[EmbeddedChunk {
            chunk_id: "other".into(),
            content_hash: other_hash,
            model_id: "legacy-model".into(),
            vector: basis(0),
        }],
    )
    .unwrap();

    let filter = retrieval_filter(&conn, &RetrieveArgs::default()).unwrap();
    let hits = retrieve_semantic(&conn, &basis(0), &filter, false, 10).unwrap();
    let ids: Vec<&str> = hits.iter().map(|hit| hit.chunk_id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["exact", "near"],
        "orthogonal noise, stale hashes, and other models must be excluded"
    );
    assert!(hits[0].score > hits[1].score);
}

fn seed_interaction(conn: &Connection, id: &str, occurred_at: &str, chunks: &[String]) {
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at) VALUES (?1, 'note', ?1, ?2)",
        params![id, occurred_at],
    )
    .unwrap();
    seed_chunks(conn, "interaction", id, chunks);
}

fn seed_chunks(conn: &Connection, record_type: &str, record_id: &str, chunks: &[String]) {
    for (index, text) in chunks.iter().enumerate() {
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                format!("{record_id}-{index}"),
                record_type,
                record_id,
                index as i64,
                text,
                crate::text::content_hash(text)
            ],
        )
        .unwrap();
    }
}

fn lexical_ids(conn: &Connection, args: RetrieveArgs<'_>) -> Vec<String> {
    retrieve_outcome(
        conn,
        RetrieveArgs {
            lexical_only: true,
            ..args
        },
        None::<&mut FixedQueryEmbedder>,
        false,
    )
    .unwrap()
    .hits
    .into_iter()
    .map(|hit| hit.record_id)
    .collect()
}

#[test]
fn archived_records_do_not_use_up_the_limit() {
    let conn = brain_schema::open_in_memory().unwrap();
    for index in 0..60 {
        let id = format!("t-{index}");
        conn.execute(
            "INSERT INTO tasks (id, title, archived_at) VALUES (?1, 'Old', '2026-01-01T00:00:00Z')",
            params![id],
        )
        .unwrap();
        seed_chunks(&conn, "task", &id, &[format!("budget budget {index}")]);
    }
    seed_interaction(
        &conn,
        "live",
        "2026-06-01T10:00:00Z",
        &["A much longer note that mentions the budget only once in passing.".into()],
    );
    for sort in ["relevance", "recency"] {
        let ids = lexical_ids(
            &conn,
            RetrieveArgs {
                query: Some("budget"),
                sort,
                limit: 5,
                ..Default::default()
            },
        );
        assert_eq!(ids, ["live"], "sort {sort}");
    }
}

#[test]
fn one_long_record_does_not_crowd_out_the_others() {
    let conn = brain_schema::open_in_memory().unwrap();
    let long: Vec<String> = (0..260).map(|i| format!("budget budget {i}")).collect();
    seed_interaction(&conn, "long", "2026-06-09T10:00:00Z", &long);
    for index in 0..5 {
        seed_interaction(
            &conn,
            &format!("other-{index}"),
            "2026-06-01T10:00:00Z",
            &[format!(
                "Longer note number {index} which mentions the budget once, among other things."
            )],
        );
    }
    for sort in ["relevance", "recency"] {
        for limit in [5, 20] {
            let ids: HashSet<String> = lexical_ids(
                &conn,
                RetrieveArgs {
                    query: Some("budget"),
                    sort,
                    limit,
                    ..Default::default()
                },
            )
            .into_iter()
            .collect();
            assert_eq!(ids.len(), limit.min(6), "sort {sort}, limit {limit}");
        }
    }
}

#[test]
fn a_large_limit_is_not_silently_capped() {
    let conn = brain_schema::open_in_memory().unwrap();
    for index in 0..300 {
        seed_interaction(
            &conn,
            &format!("i-{index}"),
            "2026-06-01T10:00:00Z",
            &[format!("budget item {index}")],
        );
    }
    for after in [None, Some("2026-01-01")] {
        let ids = lexical_ids(
            &conn,
            RetrieveArgs {
                query: Some("budget"),
                sort: "relevance",
                limit: 400,
                after,
                ..Default::default()
            },
        );
        assert_eq!(ids.len(), 300);
    }
}

#[test]
fn recency_sort_keeps_exact_matches_ahead_of_newer_loose_ones() {
    let conn = brain_schema::open_in_memory().unwrap();
    seed_interaction(
        &conn,
        "exact",
        "2026-01-05T10:00:00Z",
        &["The everlywell credentials are in the vault.".into()],
    );
    for index in 0..30 {
        seed_interaction(
            &conn,
            &format!("loose-{index:02}"),
            &format!("2026-05-{:02}T10:00:00Z", index + 1),
            &[format!("Rotated credentials batch {index}.")],
        );
    }
    let ids = lexical_ids(
        &conn,
        RetrieveArgs {
            query: Some("everlywell credentials"),
            sort: "recency",
            limit: 3,
            ..Default::default()
        },
    );
    // Still newest first, with the exact match among them.
    assert_eq!(ids, ["loose-29", "loose-28", "exact"]);
}

#[test]
fn relaxed_search_keeps_hits_matched_by_stemming_or_accent_folding() {
    let conn = brain_schema::open_in_memory().unwrap();
    for (id, text) in [
        ("stem", "The credential was rotated."),
        ("accent", "José signed the lease."),
        // Only the Porter stemmer connects "relational" and "relate".
        ("porter", "They relate well."),
    ] {
        seed_interaction(&conn, id, "2026-06-01T10:00:00Z", &[text.into()]);
    }
    for (query, id, highlight) in [
        ("credentials audit", "stem", Some("[credential]")),
        ("Jose contract", "accent", Some("[José]")),
        ("relational audit", "porter", None),
    ] {
        let outcome = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some(query),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(outcome.hits.len(), 1, "{query}");
        assert_eq!(outcome.hits[0].record_id, id);
        if let Some(highlight) = highlight {
            assert!(
                outcome.hits[0].snippet.contains(highlight),
                "{}",
                outcome.hits[0].snippet
            );
        }
    }
}

#[test]
fn notes_facts_and_profiles_of_archived_records_are_hidden() {
    let conn = brain_schema::open_in_memory().unwrap();
    conn.execute_batch(
        "INSERT INTO interactions (id, kind, title) VALUES ('i1', 'email', 'Mail');
         INSERT INTO people (id, full_name) VALUES ('p1', 'Maya Chen');
         INSERT INTO organizations (id, name) VALUES ('o1', 'Quokka');
         INSERT INTO ai_notes (id, interaction_id, kind, title, content)
           VALUES ('n-mail', 'i1', 'summary', 'Mail summary', 'zanzibar');
         INSERT INTO ai_notes (id, subject_type, subject_id, kind, title, content)
           VALUES ('n-brief', 'daily_brief', '2026-06-01', 'daily_brief', 'Brief', 'zanzibar');
         INSERT INTO extracted_facts
           (id, subject_type, subject_id, key, value_text, source_record_type, source_record_id)
           VALUES ('f-subject', 'organization', 'o1', 'k1', 'zanzibar', NULL, NULL),
                  ('f-source', 'person', 'p1', 'k2', 'zanzibar', 'interaction', 'i1');
         INSERT INTO organization_profiles (id, organization_id, one_line_description, researched_at)
           VALUES ('op1', 'o1', 'Zanzibar trader', '2026-06-01T10:00:00Z');",
    )
    .unwrap();
    for (record_type, id) in [
        ("ai_note", "n-mail"),
        ("ai_note", "n-brief"),
        ("extracted_fact", "f-subject"),
        ("extracted_fact", "f-source"),
        ("organization_profile", "op1"),
    ] {
        seed_chunks(&conn, record_type, id, &[format!("zanzibar {id}")]);
    }
    let visible = || -> HashSet<String> {
        lexical_ids(
            &conn,
            RetrieveArgs {
                query: Some("zanzibar"),
                sort: "relevance",
                limit: 10,
                ..Default::default()
            },
        )
        .into_iter()
        .collect()
    };
    assert_eq!(visible().len(), 5);

    // Profiles are dated by their research, so date filters can find them.
    let profiles = lexical_ids(
        &conn,
        RetrieveArgs {
            query: Some("zanzibar"),
            record_types: vec!["organization_profile"],
            sort: "relevance",
            limit: 10,
            after: Some("2026-06-01"),
            before: Some("2026-06-01"),
            ..Default::default()
        },
    );
    assert_eq!(profiles, ["op1"]);

    conn.execute_batch(
        "UPDATE interactions SET archived_at = '2026-06-02T00:00:00Z';
         UPDATE organizations SET archived_at = '2026-06-02T00:00:00Z';",
    )
    .unwrap();
    assert_eq!(visible(), HashSet::from(["n-brief".to_string()]));
}

#[test]
fn dates_with_different_offsets_filter_and_sort_chronologically() {
    let conn = brain_schema::open_in_memory().unwrap();
    // `later` is 04:30Z on June 2, though its text sorts before `earlier`.
    seed_interaction(
        &conn,
        "later",
        "2026-06-01T23:30:00-05:00",
        &["budget one".into()],
    );
    seed_interaction(
        &conn,
        "earlier",
        "2026-06-02T03:00:00Z",
        &["budget two".into()],
    );
    // SQLite cannot parse this offset; the record is still found by its day.
    seed_interaction(
        &conn,
        "odd",
        "2026-05-20T10:00:00 PST",
        &["budget three".into()],
    );

    for query in [Some("budget"), None] {
        let ids = |after, before| {
            lexical_ids(
                &conn,
                RetrieveArgs {
                    query,
                    sort: "recency",
                    limit: 5,
                    after,
                    before,
                    ..Default::default()
                },
            )
        };
        assert_eq!(ids(Some("2026-05-01"), None), ["later", "earlier", "odd"]);
        assert_eq!(ids(Some("2026-06-02T04:00:00Z"), None), ["later"]);
        assert_eq!(ids(Some("2026-06-02T06:00:00+0200"), None), ["later"]);
        assert_eq!(ids(None, Some("2026-06-02T03:30:00Z")), ["earlier", "odd"]);
        assert_eq!(ids(None, Some("2026-05-20")), ["odd"]);
    }

    for bad in [
        "yesterday",
        "now",
        "June 2 2026",
        "2026-06",
        "2026",
        "2026-02-30",
        "2026-06-01Tnoon",
    ] {
        let result = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("budget"),
                limit: 5,
                after: Some(bad),
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        );
        let message = result.err().expect(bad).to_string();
        assert!(message.contains("'after'"), "{message}");
    }
}
