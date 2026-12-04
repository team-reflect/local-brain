//! Read commands: `brain search`, `brain show`, `brain retrieve`, and
//! `brain get-records`. Shared structured `*_value` entry points also back the
//! native `brain mcp` server so CLI and MCP stay strictly in sync.

mod intro;
mod query;
mod records;
mod retrieve;
mod search;
mod show;

pub use intro::{intro, intro_paths_value, IntroArgs};
pub(crate) use intro::{INTRO_DEFAULT_LIMIT, INTRO_DEFAULT_MAX_HOPS};
pub(crate) use query::{DEFAULT_RECORD_DETAIL_CHARS, MAX_RECORD_DETAIL_CHARS};
pub use records::{get_records, get_records_value, GetRecordsArgs};
pub use retrieve::{retrieve, retrieve_value, RetrieveArgs};
pub use search::{search, search_value};
pub(crate) use show::resolve_person_id_for_show;
pub use show::{show, show_value};
