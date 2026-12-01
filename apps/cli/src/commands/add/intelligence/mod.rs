//! Staged import and enrichment commands: transcripts, AI notes, daily briefs,
//! extracted facts, profile enrichment, tags, and fact promotion. These are
//! provider-neutral writes; upstream-specific agents translate Gmail, Granola,
//! Reflect notes, and other sources into these typed calls.

mod ai_note;
mod brief;
mod enrich;
mod fact;
mod tag;
mod transcript;

use serde_json::json;

use crate::error::CliError;
use crate::output::print_json;

pub use ai_note::{add_ai_note, AddAiNoteArgs};
pub use brief::{brief_get, brief_set, get_daily_brief_value, SetBriefArgs};
pub use enrich::{enrich_organization, enrich_person, EnrichOrganizationArgs, EnrichPersonArgs};
pub use fact::{add_fact, promote_fact, AddFactArgs, PromoteFactArgs};
pub use tag::{attach_tag, ensure_tag, TagAttachArgs, TagEnsureArgs};
pub use transcript::{add_transcript, AddTranscriptArgs};

pub(super) fn report_written(
    json_output: bool,
    kind: &str,
    id: &str,
    chunk_count: usize,
) -> Result<(), CliError> {
    if json_output {
        print_json(&json!({
            "kind": kind,
            "id": id,
            "chunkCount": chunk_count,
        }))
    } else {
        println!("{kind} {id} ({chunk_count} chunks)");
        Ok(())
    }
}
