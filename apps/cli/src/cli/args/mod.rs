pub mod add;
pub mod cleanup;
pub mod maintenance;
pub mod read;
pub mod report;

use std::path::PathBuf;

use clap::{Parser, Subcommand};

pub use add::*;
pub use cleanup::*;
pub use maintenance::*;
pub use read::*;
pub use report::*;

#[derive(Parser)]
#[command(
    name = "brain",
    version,
    about = "Agent interface to a Local Brain database"
)]
pub struct Cli {
    /// Path to a brain folder (uses <DIR>/brain.sqlite; overrides $BRAIN_ROOT).
    #[arg(long, global = true, value_name = "DIR", conflicts_with = "db")]
    pub brain: Option<PathBuf>,

    /// Path to the brain database (advanced exact-file override; overrides $BRAIN_DB).
    #[arg(long, global = true, value_name = "PATH")]
    pub db: Option<PathBuf>,

    /// Emit JSON on stdout instead of human-readable text.
    #[arg(long, global = true)]
    pub json: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Print the resolved database path and schema status.
    Status,
    /// Print the resolved database path only.
    Path,
    /// Report environment and database health.
    Doctor,
    /// Print the machine-readable CLI contract for local agents.
    Contract,
    /// Add a record (person, asset, document, interaction, or task).
    Add {
        // Boxed because the `add` subcommands carry by far the largest argument
        // structs; without indirection the whole `Command` enum is sized to them
        // (clippy::large_enum_variant).
        #[command(subcommand)]
        what: Box<AddCommand>,
    },
    /// Source-led import phases and completeness checks.
    Import {
        #[command(subcommand)]
        what: Box<ImportCommand>,
    },
    /// Repair identity and participant links after an audited import issue.
    Repair {
        #[command(subcommand)]
        what: RepairCommand,
    },
    /// Merge duplicate records after review.
    Merge {
        #[command(subcommand)]
        what: MergeCommand,
    },
    /// Soft-archive a record after cleanup.
    Archive {
        #[command(subcommand)]
        what: ArchiveCommand,
    },
    /// Remove a typed link between two records.
    Unlink(UnlinkArgs),
    /// Maintain an existing person record.
    Person {
        #[command(subcommand)]
        what: PersonCommand,
    },
    /// Enrich an existing person or organization profile.
    Enrich {
        #[command(subcommand)]
        what: Box<EnrichCommand>,
    },
    /// Add a hidden memory (atomic claim) with provenance links.
    Remember(RememberArgs),
    /// Promote an extracted fact into a curated hidden memory.
    Promote {
        #[command(subcommand)]
        what: PromoteCommand,
    },
    /// Ensure or attach tags to typed records.
    Tag {
        #[command(subcommand)]
        what: TagCommand,
    },
    /// Show or set the user's own (self) person and known handles.
    #[command(name = "self")]
    SelfPerson {
        #[command(subcommand)]
        what: SelfCommand,
    },
    /// Link a person to an organization (employer affiliation).
    Affiliate(AffiliateArgs),
    /// Propose, list, accept, or dismiss curation suggestions.
    Suggest {
        #[command(subcommand)]
        what: SuggestCommand,
    },
    /// Manage upstream source identities for imports.
    Source {
        #[command(subcommand)]
        what: SourceCommand,
    },
    /// Manage existing assets.
    Asset {
        #[command(subcommand)]
        what: AssetCommand,
    },
    /// Full-text search across your records.
    Search(SearchArgs),
    /// Compute and maintain local semantic embeddings for content chunks.
    Embed(EmbedArgs),
    /// Agent-oriented grounded recall over universal content chunks.
    Retrieve(RetrieveArgs),
    /// Load bounded context for records found by retrieve.
    #[command(name = "get-records")]
    GetRecords(GetRecordsArgs),
    /// Today's brief: tasks, upcoming events, and recent interactions.
    Today,
    /// Chronological upcoming events and meetings.
    Calendar(CalendarArgs),
    /// Get or set the daily narrative brief AI note.
    Brief {
        #[command(subcommand)]
        what: BriefCommand,
    },
    /// Database health checks, deduplication, stale task triage, and vacuum.
    Maintenance {
        #[command(subcommand)]
        what: MaintenanceCommand,
    },
    /// Run a native stdio MCP (Model Context Protocol) JSON-RPC 2.0 server.
    Mcp,
    /// Generate a report.
    Report {
        #[command(subcommand)]
        what: ReportCommand,
    },
    /// Task planning and evidence-backed task maintenance.
    Tasks {
        #[command(subcommand)]
        what: TasksCommand,
    },
    /// Records created/updated since a timestamp.
    Changes(ChangesArgs),
    /// One-call read-first context for an importing agent.
    ImportContext(ImportContextArgs),
    /// The user-centered knowledge graph as JSON.
    Graph(GraphArgs),
    /// Find ranked warm-intro paths from self to a person or organization.
    Intro(IntroArgs),
    /// Show a record by kind and id.
    Show {
        /// person | organization | project | task
        kind: String,
        id: String,
    },
}
