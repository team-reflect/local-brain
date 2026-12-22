//! `brain embed` — inspect embedding coverage and run incremental local
//! embedding backfill + orphan pruning over `content_chunks`.
//!
//! Progress diagnostics go strictly to stderr; stdout carries only JSON (with
//! `--json`) or a concise one-line summary.

use std::time::Instant;

use brain_embed::{
    clear_embeddings, embed_pending_chunks_with_progress, embedding_status, ensure_chunk_hashes,
    has_complete_model_cache, prune_orphans, resolve_default_cache_dir, supported, EmbedRunSummary,
    LocalEmbedder, TextEmbedder, MODEL_ID, MODEL_SIZE,
};
use rusqlite::Connection;

use crate::error::CliError;
use crate::output::{diag, print_json};

// The SQLite vec0 schema must always match the embedding runtime's vector width.
const _: () = assert!(brain_embed::VECTOR_DIM == brain_schema::EMBEDDING_DIMS);

/// Emit download progress to stderr every 16 MiB (and at completion).
const DOWNLOAD_PROGRESS_STEP: u64 = 16 * 1024 * 1024;

/// Options for `brain embed` backfill execution.
#[derive(Debug, Clone, Copy)]
pub struct EmbedRunArgs {
    pub batch_size: usize,
    pub limit: Option<usize>,
    pub rebuild: bool,
}

/// `brain embed --status` — read-only embedding coverage without loading the model.
pub fn status(conn: &Connection, json: bool) -> Result<(), CliError> {
    let summary = embedding_status(conn).map_err(|err| CliError::Runtime(err.to_string()))?;
    if json {
        print_json(&serde_json::to_value(&summary)?)
    } else {
        println!(
            "{}/{} chunks embedded ({:.1}%) — {} pending, {} orphan [{}]",
            summary.embedded_chunks,
            summary.total_chunks,
            summary.coverage_pct,
            summary.pending_chunks,
            summary.orphan_embeddings,
            summary.model_id
        );
        Ok(())
    }
}

/// `brain embed` — prune orphans and incrementally embed pending content chunks.
pub fn run(conn: &mut Connection, json: bool, args: EmbedRunArgs) -> Result<(), CliError> {
    let summary = run_inner(conn, args, None::<&mut LocalEmbedder>)?;
    if json {
        print_json(&serde_json::to_value(&summary)?)
    } else {
        println!(
            "embedded {} chunks (skipped {}, pruned {}, remaining {}, {}/{} = {:.1}%) in {}ms [{}]",
            summary.embedded,
            summary.skipped,
            summary.pruned,
            summary.remaining,
            summary.total_chunks.saturating_sub(summary.remaining),
            summary.total_chunks,
            summary.coverage_pct,
            summary.elapsed_ms,
            summary.model_id
        );
        Ok(())
    }
}

fn load_embedder() -> Result<LocalEmbedder, CliError> {
    if !supported() {
        return Err(CliError::Runtime(
            "local embeddings are not supported on this platform or CPU (requires Apple Silicon, or x86_64 with AVX2/FMA/F16C)"
                .into(),
        ));
    }
    let cache_dir = resolve_default_cache_dir();
    if !has_complete_model_cache(&cache_dir) {
        diag(&format!(
            "downloading embedding model {MODEL_ID} ({:.1} MB) into {}...",
            MODEL_SIZE as f64 / (1024.0 * 1024.0),
            cache_dir.display()
        ));
    } else {
        diag(&format!("loading embedding model {MODEL_ID}..."));
    }
    let mut last_logged: Option<u64> = None;
    let embedder = LocalEmbedder::load_default_with_progress(|downloaded| {
        let due = last_logged.is_none_or(|prev| {
            downloaded.abs_diff(prev) >= DOWNLOAD_PROGRESS_STEP || downloaded == MODEL_SIZE
        });
        if due {
            last_logged = Some(downloaded);
            let pct = (downloaded as f64 / MODEL_SIZE as f64) * 100.0;
            diag(&format!(
                "downloaded {:.1}/{:.1} MB ({pct:.0}%)",
                downloaded as f64 / (1024.0 * 1024.0),
                MODEL_SIZE as f64 / (1024.0 * 1024.0),
            ));
        }
    })
    .map_err(|err| CliError::Runtime(format!("failed to load embedding model: {err}")))?;
    diag(&format!(
        "loaded {MODEL_ID} from {}",
        embedder.cache_dir().display()
    ));
    Ok(embedder)
}

fn run_inner<E: TextEmbedder>(
    conn: &mut Connection,
    args: EmbedRunArgs,
    injected_embedder: Option<&mut E>,
) -> Result<EmbedRunSummary, CliError> {
    if args.batch_size == 0 {
        return Err(CliError::Runtime("--batch-size must be at least 1".into()));
    }

    let started = Instant::now();
    let mut cleared = 0usize;
    let mut loaded = None;
    if args.rebuild {
        // Load the model first: if that fails, the existing vectors must survive.
        let has_chunks = embedding_status(conn)
            .map_err(|err| CliError::Runtime(err.to_string()))?
            .total_chunks
            > 0;
        if injected_embedder.is_none() && has_chunks && args.limit != Some(0) {
            loaded = Some(load_embedder()?);
        }
        diag("clearing existing embeddings for rebuild...");
        let tx = conn.transaction()?;
        cleared = clear_embeddings(&tx).map_err(|err| CliError::Runtime(err.to_string()))?;
        tx.commit()?;
    }

    // Fast path: check once before paying model startup cost. If nothing needs
    // inference, prune any orphans without loading the model.
    ensure_chunk_hashes(conn).map_err(|err| CliError::Runtime(err.to_string()))?;
    let before = embedding_status(conn).map_err(|err| CliError::Runtime(err.to_string()))?;
    if before.pending_chunks == 0 || args.limit == Some(0) {
        let pruned_orphans = if before.orphan_embeddings > 0 {
            let tx = conn.transaction()?;
            let count = prune_orphans(&tx).map_err(|err| CliError::Runtime(err.to_string()))?;
            tx.commit()?;
            count
        } else {
            0
        };
        let after = if pruned_orphans > 0 {
            embedding_status(conn).map_err(|err| CliError::Runtime(err.to_string()))?
        } else {
            before.clone()
        };
        return Ok(EmbedRunSummary {
            model_id: MODEL_ID.to_string(),
            embedded: 0,
            skipped: before.embedded_chunks,
            pruned: cleared + pruned_orphans,
            remaining: after.pending_chunks,
            total_chunks: after.total_chunks,
            coverage_pct: after.coverage_pct,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
    }

    let mut on_progress = |done: usize, total: usize| {
        diag(&format!("embedded {done}/{total} chunks"));
    };

    let mut summary = if let Some(embedder) = injected_embedder {
        embed_pending_chunks_with_progress(
            conn,
            embedder,
            args.batch_size,
            args.limit,
            Some(&mut on_progress),
        )
        .map_err(|err| CliError::Runtime(err.to_string()))?
    } else {
        let mut embedder = match loaded {
            Some(embedder) => embedder,
            None => load_embedder()?,
        };
        embed_pending_chunks_with_progress(
            conn,
            &mut embedder,
            args.batch_size,
            args.limit,
            Some(&mut on_progress),
        )
        .map_err(|err| CliError::Runtime(err.to_string()))?
    };

    summary.pruned += cleared;
    summary.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use brain_embed::{EmbedError, VECTOR_DIM};
    use rusqlite::params;

    struct StubEmbedder;

    impl TextEmbedder for StubEmbedder {
        fn embed_document(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            let mut v = vec![0.0f32; VECTOR_DIM];
            v[0] = 1.0;
            v[1] = (text.len() as f32) / 100.0;
            Ok(v)
        }

        fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            self.embed_document(text)
        }
    }

    fn insert_chunk(conn: &Connection, id: &str, text: &str) {
        let hash = crate::text::content_hash(text);
        conn.execute(
            "INSERT INTO content_chunks \
             (id, record_type, record_id, chunk_index, text, content_hash) \
             VALUES (?1, 'document', ?1, 0, ?2, ?3)",
            params![id, text, hash],
        )
        .unwrap();
    }

    #[test]
    fn embed_run_backfills_rebuilds_and_reports_camel_case_json() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        insert_chunk(&conn, "c1", "alpha note");
        insert_chunk(&conn, "c2", "beta note");
        insert_chunk(&conn, "c3", "gamma note");

        let mut embedder = StubEmbedder;
        let partial = run_inner(
            &mut conn,
            EmbedRunArgs {
                batch_size: 2,
                limit: Some(2),
                rebuild: false,
            },
            Some(&mut embedder),
        )
        .unwrap();
        assert_eq!(partial.embedded, 2);
        assert_eq!(partial.skipped, 0);
        assert_eq!(partial.remaining, 1);
        assert_eq!(partial.total_chunks, 3);

        // Verify JSON contract keys match CLI specification.
        let value = serde_json::to_value(&partial).unwrap();
        for key in [
            "modelId",
            "embedded",
            "skipped",
            "pruned",
            "remaining",
            "totalChunks",
            "coveragePct",
            "elapsedMs",
        ] {
            assert!(value.get(key).is_some(), "missing JSON key {key}");
        }

        // Rebuild clears prior 2 embeddings and re-embeds all 3.
        let rebuilt = run_inner(
            &mut conn,
            EmbedRunArgs {
                batch_size: 64,
                limit: None,
                rebuild: true,
            },
            Some(&mut embedder),
        )
        .unwrap();
        assert_eq!(rebuilt.pruned, 2);
        assert_eq!(rebuilt.embedded, 3);
        assert_eq!(rebuilt.skipped, 0);
        assert_eq!(rebuilt.remaining, 0);
        assert_eq!(rebuilt.coverage_pct, 100.0);

        // No-op rerun does not require an embedder at all.
        let noop = run_inner(
            &mut conn,
            EmbedRunArgs {
                batch_size: 64,
                limit: None,
                rebuild: false,
            },
            None::<&mut StubEmbedder>,
        )
        .unwrap();
        assert_eq!(noop.embedded, 0);
        assert_eq!(noop.skipped, 3);
        assert_eq!(noop.remaining, 0);
    }

    #[test]
    fn embed_status_reports_expected_fields_without_loading_model() {
        let conn = brain_schema::open_in_memory().unwrap();
        insert_chunk(&conn, "c1", "alpha note");
        let summary = embedding_status(&conn).unwrap();
        let value = serde_json::to_value(&summary).unwrap();
        assert_eq!(value["totalChunks"], 1);
        assert_eq!(value["embeddedChunks"], 0);
        assert_eq!(value["pendingChunks"], 1);
        assert_eq!(value["orphanEmbeddings"], 0);
        assert_eq!(value["modelId"], MODEL_ID);
        assert_eq!(value["coveragePct"], 0.0);
    }
}
