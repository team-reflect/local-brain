use clap::Parser;

#[derive(Parser)]
pub struct SearchArgs {
    pub query: String,
    #[arg(long, default_value_t = 20)]
    pub limit: usize,
}

#[derive(Parser)]
pub struct EmbedArgs {
    /// Report embedding coverage without loading the embedding model.
    #[arg(long, conflicts_with = "rebuild")]
    pub status: bool,
    /// Number of content chunks to embed per batch.
    #[arg(long, default_value_t = brain_embed::DEFAULT_BATCH_SIZE)]
    pub batch_size: usize,
    /// Optional cap on how many pending chunks to embed in this run.
    #[arg(long)]
    pub limit: Option<usize>,
    /// Clear existing embeddings before backfilling.
    #[arg(long, conflicts_with = "status")]
    pub rebuild: bool,
}

#[derive(Parser)]
pub struct RetrieveArgs {
    /// Topic or keywords. Omit only when browsing with filters.
    pub query: Option<String>,
    /// Restrict to retrievable source record types, e.g. interaction or document.
    #[arg(long = "record-type")]
    pub record_types: Vec<String>,
    /// Restrict interaction-backed chunks to these interaction kinds, e.g. email.
    #[arg(long = "kind")]
    pub kinds: Vec<String>,
    /// Restrict to records linked to this person (ID, full name, preferred name, or email).
    #[arg(long)]
    pub person: Option<String>,
    /// Restrict to records linked to this project (ID or name).
    #[arg(long)]
    pub project: Option<String>,
    /// Only records on/after this ISO timestamp or YYYY-MM-DD date.
    #[arg(long)]
    pub after: Option<String>,
    /// Only records on/before this ISO timestamp or YYYY-MM-DD date.
    #[arg(long)]
    pub before: Option<String>,
    /// relevance | recency
    #[arg(long, default_value = "relevance")]
    pub sort: String,
    #[arg(long, default_value_t = 20)]
    pub limit: usize,
    /// Maximum chunks returned from any single record (defaults to 1 when limit <= 10, else 2).
    #[arg(long = "max-per-record")]
    pub max_per_record: Option<usize>,
    /// Force lexical FTS5-only retrieval without running semantic vector search.
    #[arg(long)]
    pub lexical_only: bool,
}

#[derive(Parser)]
pub struct GetRecordsArgs {
    /// Record refs to load, e.g. interaction:01ABC or document:01XYZ.
    #[arg(value_name = "KIND:ID", required = true)]
    pub records: Vec<String>,
    /// Focus context around matching chunk ids from `brain retrieve`.
    #[arg(long = "chunk")]
    pub chunk_ids: Vec<String>,
    /// Max chunk text characters to return per record.
    #[arg(long = "max-chars", default_value_t = 4000)]
    pub max_chars_per_record: usize,
}

#[derive(Parser)]
pub struct GraphArgs {
    /// Currently only `self` is supported.
    #[arg(long, default_value = "self")]
    pub center: String,
}

#[derive(Parser)]
pub struct IntroArgs {
    /// Target person or organization (ID, email, name, or `person:<id>` / `organization:<id>`).
    pub target: String,
    /// Target record kind (`person` or `organization`). Inferred if omitted.
    #[arg(long)]
    pub kind: Option<String>,
    /// Maximum hops from self (1..=3).
    #[arg(long, default_value_t = 2)]
    pub max_hops: usize,
    /// Maximum ranked intro paths to return.
    #[arg(long, default_value_t = 10)]
    pub limit: usize,
}
