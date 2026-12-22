use std::path::PathBuf;

use clap::{Parser, Subcommand};

#[derive(Subcommand)]
pub enum CalendarCommand {
    /// List live macOS EventKit calendars and authorization status.
    Calendars,
}

#[derive(Parser)]
pub struct CalendarArgs {
    #[command(subcommand)]
    pub action: Option<CalendarCommand>,
    /// Start date (local day) or ISO timestamp. Defaults to today, or to 14 days before a
    /// past `--before`.
    #[arg(long)]
    pub after: Option<String>,
    /// End date (local day, inclusive) or ISO timestamp. Defaults to 14 days after `--after`.
    #[arg(long)]
    pub before: Option<String>,
    /// Maximum number of events to return.
    #[arg(long, default_value_t = 30)]
    pub limit: usize,
    /// Optional substring filter across title, location, summary, details, and participants.
    #[arg(long)]
    pub query: Option<String>,
    /// Calendar source: auto (live EventKit when enabled & authorized, else db), live, or db.
    #[arg(long, default_value = "auto", value_name = "auto|live|db")]
    pub source: String,
    /// List live EventKit calendars and authorization status instead of querying events.
    #[arg(long)]
    pub list_calendars: bool,
}

#[derive(Parser)]
pub struct ChangesArgs {
    #[arg(long)]
    pub since: String,
    #[arg(long, default_value_t = 50)]
    pub limit: usize,
}

#[derive(Parser)]
pub struct ImportContextArgs {
    /// Max projects/organizations to list (compare against counts for the total).
    #[arg(long, default_value_t = 50)]
    pub limit: usize,
}

#[derive(Subcommand)]
pub enum ReportCommand {
    /// The daily report.
    Daily,
}

#[derive(Subcommand)]
pub enum BriefCommand {
    /// Get the latest or date-specific daily brief AI note.
    Get(BriefGetArgs),
    /// Upsert the daily brief AI note for a date (default: today).
    Set(BriefSetArgs),
}

#[derive(Parser)]
pub struct BriefGetArgs {
    /// Optional YYYY-MM-DD date (defaults to latest brief).
    #[arg(long)]
    pub date: Option<String>,
}

#[derive(Parser)]
pub struct BriefSetArgs {
    /// Brief markdown text.
    #[arg(long)]
    pub text: Option<String>,
    /// Path to a file containing brief markdown text, or '-' to read stdin.
    #[arg(long, value_name = "PATH")]
    pub text_file: Option<PathBuf>,
    /// Target YYYY-MM-DD date (defaults to today).
    #[arg(long)]
    pub date: Option<String>,
    /// Custom title (defaults to "Daily brief - YYYY-MM-DD").
    #[arg(long)]
    pub title: Option<String>,
    /// Model name that generated the brief.
    #[arg(long)]
    pub model: Option<String>,
}

#[derive(Subcommand)]
pub enum TasksCommand {
    /// A prioritized todo list for the day.
    PlanDay {
        #[arg(long, default_value_t = 25)]
        limit: usize,
    },
    /// Evidence-backed update to an existing task.
    Update(UpdateTaskArgs),
    /// Mark an existing task complete with evidence.
    Complete(CompleteTaskArgs),
}

#[derive(Parser)]
pub struct UpdateTaskArgs {
    pub id: String,
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long)]
    pub description: Option<String>,
    #[arg(long)]
    pub status: Option<String>,
    #[arg(long)]
    pub due_at: Option<String>,
    #[arg(long)]
    pub scheduled_for: Option<String>,
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
    /// Required evidence by index `interaction:01ABC#0` or by quote
    /// `interaction:01ABC~"a phrase from the chunk"`.
    #[arg(long = "evidence", value_name = "RECORD_TYPE:ID#CHUNK_OR_~QUOTE")]
    pub evidence: Vec<String>,
}

#[derive(Parser)]
pub struct CompleteTaskArgs {
    pub id: String,
    /// Required evidence by index `interaction:01ABC#0` or by quote
    /// `interaction:01ABC~"a phrase from the chunk"`.
    #[arg(long = "evidence", value_name = "RECORD_TYPE:ID#CHUNK_OR_~QUOTE")]
    pub evidence: Vec<String>,
}
