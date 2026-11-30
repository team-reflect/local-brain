//! Read commands: `brain search`, `brain show`, `brain retrieve`, and
//! `brain get-records`. Shared structured `*_value` entry points also back the
//! native `brain mcp` server so CLI and MCP stay strictly in sync.

mod query;
mod records;
mod retrieve;
mod search;
mod show;

#[allow(unused_imports)]
pub(crate) use query::{
    entity_name_match_score, entity_search_score, DEFAULT_RECORD_DETAIL_CHARS,
    MAX_RECORD_DETAIL_CHARS,
};
pub use records::{get_records, get_records_value, GetRecordsArgs};
pub use retrieve::{retrieve, retrieve_value, RetrieveArgs};
pub use search::{search, search_value};
#[allow(unused_imports)]
pub(crate) use show::{
    resolve_organization_id_for_show, resolve_person_id_for_show, resolve_project_id_for_show,
};
pub use show::{show, show_value};
