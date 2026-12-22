use clap::{Parser, Subcommand};

#[derive(Subcommand)]
pub enum MaintenanceCommand {
    /// Report DB size, entity counts, source freshness, embeddings, duplicates, and stale tasks.
    Health,
    /// Remove duplicate AI notes, keeping the newest copy per anchor/kind/title.
    #[command(name = "dedupe-notes")]
    DedupeNotes(MaintenanceDedupeNotesArgs),
    /// List or archive stale active tasks.
    #[command(name = "stale-tasks")]
    StaleTasks(MaintenanceStaleTasksArgs),
    /// Remove deeply quoted email reply noise chunks (preserving evidence-cited chunks).
    #[command(name = "clean-quotes")]
    CleanQuotes(MaintenanceDryRunArgs),
    /// Backfill content_chunks for active tasks that have no chunks yet.
    #[command(name = "index-tasks")]
    IndexTasks(MaintenanceDryRunArgs),
    /// Recalculate people.last_interaction_at from non-archived past/current interactions.
    #[command(name = "refresh-recency")]
    RefreshRecency(MaintenanceDryRunArgs),
    /// Checkpoint WAL, VACUUM, and optimize the SQLite database.
    Vacuum,
}

#[derive(Parser)]
pub struct MaintenanceDryRunArgs {
    /// Preview changes without mutating the database.
    #[arg(long)]
    pub dry_run: bool,
}

#[derive(Parser)]
pub struct MaintenanceDedupeNotesArgs {
    /// Preview duplicate removal without mutating the database.
    #[arg(long)]
    pub dry_run: bool,
    /// Collapse duplicates sharing the same anchor, kind, and title even if content differs.
    #[arg(long)]
    pub all_matching_titles: bool,
}

#[derive(Parser)]
pub struct MaintenanceStaleTasksArgs {
    /// Minimum days since last update.
    #[arg(long, default_value_t = 30)]
    pub older_than_days: u32,
    /// Include tasks that have a due date or are scheduled ahead.
    #[arg(long)]
    pub include_with_due: bool,
    /// Restrict to tasks belonging to this project ID or name.
    #[arg(long)]
    pub project: Option<String>,
    /// Cancel and archive matching stale tasks.
    #[arg(long)]
    pub archive: bool,
    /// Provenance reason recorded when archiving stale tasks.
    #[arg(long)]
    pub reason: Option<String>,
    /// Preview without mutating the database.
    #[arg(long)]
    pub dry_run: bool,
}
