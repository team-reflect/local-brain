use std::path::PathBuf;

use clap::{Parser, Subcommand};

#[derive(Subcommand)]
pub enum AddCommand {
    /// Add a person.
    Person(AddPersonArgs),
    /// Safely add a person from an untrusted email/display-name pair.
    PersonFromEmail(AddPersonFromEmailArgs),
    /// Add or update an explicit person-to-person relationship.
    Relationship(AddRelationshipArgs),
    /// Add a binary asset file.
    Asset(AddAssetArgs),
    /// Add a reference document.
    Document(AddDocumentArgs),
    /// Add a human interaction (meeting, call, note, …).
    Interaction(AddInteractionArgs),
    /// Add an organization.
    Organization(AddOrganizationArgs),
    /// Add a user-agreed project.
    Project(AddProjectArgs),
    /// Add a task.
    Task(AddTaskArgs),
    /// Add a narrative AI artifact tied to one record.
    #[command(name = "ai-note")]
    AiNote(AddAiNoteArgs),
    /// Add an append-only extracted fact.
    Fact(AddFactArgs),
}

#[derive(Subcommand)]
pub enum ImportCommand {
    /// Import a provider-neutral interaction.
    Interaction(AddInteractionArgs),
    /// Import a provider-neutral document.
    Document(AddDocumentArgs),
    /// Import or replace a raw transcript for an interaction.
    Transcript(AddTranscriptArgs),
    /// Report incomplete document/interaction imports.
    Audit(ImportAuditArgs),
    /// Audit or promote unresolved interaction participants.
    Participants {
        #[command(subcommand)]
        what: ImportParticipantsCommand,
    },
    /// Check whether one imported record has met the completion rule.
    Finalize(ImportFinalizeArgs),
}

#[derive(Subcommand)]
pub enum ImportParticipantsCommand {
    /// Group unresolved participant handles and recommend promotion work.
    Audit(ImportParticipantsAuditArgs),
    /// Promote one unresolved email handle to a person and relink matching rows.
    Promote(ImportParticipantsPromoteArgs),
}

#[derive(Subcommand)]
pub enum EnrichCommand {
    /// Enrich a person profile.
    Person(EnrichPersonArgs),
    /// Enrich an organization and optionally write an organization profile.
    Organization(EnrichOrganizationArgs),
}

#[derive(Subcommand)]
pub enum PromoteCommand {
    /// Promote an extracted fact into a memory.
    Fact(PromoteFactArgs),
}

#[derive(Subcommand)]
pub enum TagCommand {
    /// Ensure a tag exists.
    Ensure(TagEnsureArgs),
    /// Attach an existing tag to a record.
    Attach(TagAttachArgs),
}

#[derive(Subcommand)]
pub enum SuggestCommand {
    /// Propose creating a new project (the importer must not auto-create one).
    Project(SuggestProjectArgs),
    /// Propose creating a new organization.
    Organization(SuggestOrgArgs),
    /// List suggestions (default: open).
    List(SuggestListArgs),
    /// Accept a suggestion: perform the typed write and relink cited records.
    Accept { id: String },
    /// Dismiss a suggestion (durable; it will not be re-raised).
    Dismiss { id: String },
}

#[derive(Subcommand)]
pub enum SelfCommand {
    /// Print the self person and registered handles.
    Show,
    /// Create or update the self person and known emails/phones.
    Set(SelfSetArgs),
}

#[derive(Subcommand)]
pub enum SourceCommand {
    /// Ensure an upstream source exists.
    Ensure(EnsureSourceArgs),
}

#[derive(Subcommand)]
pub enum AssetCommand {
    /// Manage searchable text for an existing asset.
    Text {
        #[command(subcommand)]
        what: AssetTextCommand,
    },
}

#[derive(Subcommand)]
pub enum AssetTextCommand {
    /// Set or replace searchable text for an existing asset.
    Set(AssetTextSetArgs),
}

#[derive(Parser)]
pub struct AddPersonArgs {
    #[arg(long)]
    pub full_name: String,
    #[arg(long)]
    pub preferred_name: Option<String>,
    #[arg(long)]
    pub email: Vec<String>,
    #[arg(long)]
    pub phone: Vec<String>,
    #[arg(long)]
    pub headline: Option<String>,
    #[arg(long)]
    pub location: Option<String>,
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub notes: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long, default_value = "contact")]
    pub external_kind: String,
    #[arg(long)]
    pub external_id: Option<String>,
    #[arg(long)]
    pub original_url: Option<String>,
    #[arg(long)]
    pub allow_duplicate: bool,
    /// Employer organization name; find-or-creates the org and an affiliation.
    #[arg(long)]
    pub org: Option<String>,
    /// Employer email domain used to dedupe the org (e.g. evensendesign.com).
    #[arg(long)]
    pub org_domain: Option<String>,
    /// Job title for the employer affiliation.
    #[arg(long)]
    pub title: Option<String>,
    /// Affiliation role label.
    #[arg(long)]
    pub role: Option<String>,
    /// Mark this organization as the person's current employer.
    #[arg(long)]
    pub current: bool,
}

#[derive(Parser)]
pub struct AddPersonFromEmailArgs {
    #[arg(long)]
    pub full_name: String,
    #[arg(long)]
    pub email: String,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long)]
    pub external_id: Option<String>,
    #[arg(long)]
    pub headline: Option<String>,
    #[arg(long)]
    pub phone: Option<String>,
    #[arg(long)]
    pub location: Option<String>,
    /// Employer organization name; find-or-creates the org and an affiliation.
    #[arg(long)]
    pub org: Option<String>,
    /// Employer email domain used to dedupe the org.
    #[arg(long)]
    pub org_domain: Option<String>,
    /// Job title for the employer affiliation.
    #[arg(long)]
    pub title: Option<String>,
    /// Mark this organization as the person's current employer.
    #[arg(long)]
    pub current: bool,
}

#[derive(Parser)]
pub struct AddRelationshipArgs {
    /// Source person (`person:<id>`, ID, email, name, or `self`). Directed kinds: introduced_by (introduced -> introducer), reports_to (subordinate -> manager), advisor (advisor -> advisee), investor (investor -> founder), mentor (mentor -> mentee).
    #[arg(long)]
    pub from: String,
    /// Target person (`person:<id>`, ID, email, name, or `self`).
    #[arg(long)]
    pub to: String,
    /// Relationship kind (normalized lowercase snake_case, e.g. close_friend, friend, spouse, partner, family, cofounder, colleague, former_coworker, classmate, neighbor, advisor, investor, mentor, reports_to, introduced_by, knows).
    #[arg(long)]
    pub kind: String,
    /// undirected | directed (defaults to directed for introduced_by/reports_to/mentor/advisor/investor, else undirected).
    #[arg(long)]
    pub direction: Option<String>,
    /// Optional closeness strength (1..5).
    #[arg(long)]
    pub strength: Option<i64>,
    /// Optional confidence score (0.0..1.0).
    #[arg(long)]
    pub confidence: Option<f64>,
    /// Optional relationship start date (YYYY-MM-DD).
    #[arg(long)]
    pub started_on: Option<String>,
    /// Optional relationship end date (YYYY-MM-DD).
    #[arg(long)]
    pub ended_on: Option<String>,
    /// Optional free-text notes about how they know each other.
    #[arg(long)]
    pub notes: Option<String>,
    /// Optional upstream source slug.
    #[arg(long)]
    pub source: Option<String>,
    /// Optional evidence reference (`record_type:id`, `record_type:id#chunk`, `record_type:id~quote`, or `chunk:id`).
    #[arg(long)]
    pub evidence: Option<String>,
}

#[derive(Parser)]
pub struct AddOrganizationArgs {
    #[arg(long)]
    pub name: String,
    #[arg(long)]
    pub kind: Option<String>,
    #[arg(long)]
    pub domain: Option<String>,
    #[arg(long)]
    pub headline: Option<String>,
    #[arg(long)]
    pub location: Option<String>,
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub website: Option<String>,
    #[arg(long)]
    pub industry: Option<String>,
    #[arg(long)]
    pub hq_city: Option<String>,
    #[arg(long)]
    pub hq_region: Option<String>,
    #[arg(long)]
    pub hq_country: Option<String>,
    #[arg(long)]
    pub notes: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long, default_value = "record")]
    pub external_kind: String,
    #[arg(long)]
    pub external_id: Option<String>,
    #[arg(long)]
    pub original_url: Option<String>,
    #[arg(long)]
    pub allow_duplicate: bool,
}

#[derive(Parser)]
pub struct AffiliateArgs {
    #[arg(long)]
    pub person: String,
    #[arg(long)]
    pub org: String,
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long)]
    pub department: Option<String>,
    #[arg(long)]
    pub role: Option<String>,
    #[arg(long)]
    pub role_family: Option<String>,
    #[arg(long)]
    pub seniority: Option<String>,
    #[arg(long)]
    pub current: bool,
    #[arg(long)]
    pub primary: bool,
}

#[derive(Parser)]
pub struct AddAssetArgs {
    #[arg(long, value_name = "PATH")]
    pub file: PathBuf,
    #[arg(long, default_value = "attachment")]
    pub kind: String,
    #[arg(long)]
    pub mime_type: Option<String>,
    #[arg(long)]
    pub original_filename: Option<String>,
    #[arg(long)]
    pub original_url: Option<String>,
    #[arg(long)]
    pub text: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub text_file: Option<PathBuf>,
    #[arg(long, default_value = "manual")]
    pub text_source: String,
    #[arg(long, default_value = "attachment")]
    pub role: String,
    #[arg(long)]
    pub caption: Option<String>,
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
    #[arg(long)]
    pub allow_duplicate: bool,
}

#[derive(Parser)]
pub struct AddDocumentArgs {
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long)]
    pub kind: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long, default_value = "record")]
    pub external_kind: String,
    #[arg(long)]
    pub external_id: Option<String>,
    #[arg(long)]
    pub original_path: Option<String>,
    #[arg(long)]
    pub original_url: Option<String>,
    #[arg(long)]
    pub text: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub text_file: Option<PathBuf>,
    /// Link to a record, e.g. `--link person:01ABC` (repeatable).
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
    #[arg(long)]
    pub allow_duplicate: bool,
}

#[derive(Parser)]
pub struct AddInteractionArgs {
    /// Interaction kind, e.g. note, meeting, call, email, message, event.
    #[arg(long, default_value = "note")]
    pub kind: String,
    /// Short display title.
    #[arg(long)]
    pub title: Option<String>,
    /// When the interaction/event starts or happened (ISO timestamp or YYYY-MM-DD).
    #[arg(long)]
    pub occurred_at: Option<String>,
    /// When the interaction/event ends (ISO timestamp or YYYY-MM-DD).
    #[arg(long)]
    pub ended_at: Option<String>,
    /// Venue, address, or meaningful location label.
    #[arg(long)]
    pub location: Option<String>,
    /// Upstream source slug, e.g. gmail, google_calendar, google_people.
    #[arg(long)]
    pub source: Option<String>,
    /// Upstream identity scope, e.g. record, message, thread, event.
    #[arg(long, default_value = "record")]
    pub external_kind: String,
    /// Stable upstream record id scoped to --source.
    #[arg(long)]
    pub external_id: Option<String>,
    /// Provider URL for the original record.
    #[arg(long)]
    pub original_url: Option<String>,
    /// Optional readable body text. Use --text-file for large bodies.
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub text: Option<String>,
    /// Optional file containing body text, or '-' to read stdin.
    #[arg(long, value_name = "PATH")]
    pub text_file: Option<PathBuf>,
    /// Raw provider payload JSON stored on the interaction.
    #[arg(long)]
    pub metadata_json: Option<String>,
    /// File containing raw provider payload JSON, or '-' to read stdin.
    #[arg(long, value_name = "PATH")]
    pub metadata_json_file: Option<PathBuf>,
    /// Structured event payload JSON; valid only with --kind event.
    #[arg(long)]
    pub event_json: Option<String>,
    /// File containing structured event payload JSON, or '-' to read stdin.
    #[arg(long, value_name = "PATH")]
    pub event_json_file: Option<PathBuf>,
    /// Typed link to an existing record, e.g. person:01ABC or project:01XYZ.
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
    /// Raw unresolved participant, e.g. attendee:Alice <alice@example.com>.
    #[arg(long = "participant", value_name = "ROLE:NAME <EMAIL>")]
    pub participants: Vec<String>,
    /// Participant row for the user's own self person, e.g. attendee:You <you@example.com>.
    #[arg(long = "self-participant", value_name = "ROLE:NAME <EMAIL>")]
    pub self_participants: Vec<String>,
    /// Force a new record even if content or external identity already matches.
    #[arg(long)]
    pub allow_duplicate: bool,
    /// Replace body text and regenerated chunks on a source-backed re-import.
    #[arg(long)]
    pub replace_body: bool,
    /// On a source-backed re-import, re-digest the body when it changed and let a
    /// supplied time or location overwrite the stored one. Safe to pass on every
    /// daily-automation re-import.
    #[arg(long)]
    pub refresh: bool,
    /// Strip quoted email reply chains before storing and chunking body text.
    #[arg(long)]
    pub strip_quoted_replies: bool,
}

#[derive(Parser)]
pub struct AddProjectArgs {
    #[arg(long)]
    pub name: String,
    #[arg(long, default_value = "active")]
    pub status: String,
    #[arg(long)]
    pub kind: Option<String>,
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub notes: Option<String>,
    #[arg(long)]
    pub started_on: Option<String>,
    #[arg(long)]
    pub target_date: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long, default_value = "record")]
    pub external_kind: String,
    #[arg(long)]
    pub external_id: Option<String>,
    #[arg(long)]
    pub original_url: Option<String>,
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
    #[arg(long)]
    pub allow_duplicate: bool,
}

#[derive(Parser)]
pub struct AddTaskArgs {
    #[arg(long)]
    pub title: String,
    #[arg(long, default_value = "open")]
    pub status: String,
    #[arg(long)]
    pub due_at: Option<String>,
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
    /// Source chunk evidence by index `interaction:01ABC#0` or by quote
    /// `interaction:01ABC~"a phrase from the chunk"`.
    #[arg(long = "evidence", value_name = "RECORD_TYPE:ID#CHUNK_OR_~QUOTE")]
    pub evidence: Vec<String>,
    /// Person ID to assign this task to (repeatable; creates task_people row with role='assignee').
    #[arg(long, value_name = "PERSON_ID")]
    pub assignee: Vec<String>,
}

#[derive(Parser)]
pub struct AddTranscriptArgs {
    #[arg(long)]
    pub interaction: String,
    #[arg(long)]
    pub text: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub text_file: Option<PathBuf>,
    #[arg(long, default_value = "plain_text")]
    pub format: String,
    #[arg(long)]
    pub language: Option<String>,
    #[arg(long)]
    pub segments_json: Option<String>,
    #[arg(long)]
    pub recording_url: Option<String>,
    #[arg(long)]
    pub storage_path: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long, default_value = "transcript")]
    pub external_kind: String,
    #[arg(long)]
    pub external_id: Option<String>,
    #[arg(long)]
    pub transcribed_by: Option<String>,
    #[arg(long)]
    pub transcribed_at: Option<String>,
    #[arg(long)]
    pub metadata_json: Option<String>,
}

#[derive(Parser)]
pub struct AddAiNoteArgs {
    #[arg(long, default_value = "summary")]
    pub kind: String,
    #[arg(long)]
    pub interaction: Option<String>,
    #[arg(long)]
    pub document: Option<String>,
    #[arg(long, value_name = "KIND:ID")]
    pub subject: Option<String>,
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long)]
    pub text: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub text_file: Option<PathBuf>,
    #[arg(long, default_value = "markdown")]
    pub content_format: String,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub prompt_fingerprint: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long)]
    pub metadata_json: Option<String>,
    #[arg(long = "evidence", value_name = "RECORD_TYPE:ID#CHUNK_OR_~QUOTE")]
    pub evidence: Vec<String>,
    /// Update an existing AI note with the same anchor, kind, and title instead of creating a duplicate.
    #[arg(long)]
    pub upsert: bool,
}

#[derive(Parser)]
pub struct AddFactArgs {
    #[arg(long, value_name = "KIND:ID")]
    pub subject: String,
    #[arg(long)]
    pub key: String,
    #[arg(long)]
    pub value_text: Option<String>,
    #[arg(long)]
    pub value_json: Option<String>,
    #[arg(long)]
    pub confidence: Option<f64>,
    #[arg(long, value_name = "KIND:ID")]
    pub source_record: Option<String>,
    #[arg(long)]
    pub source_excerpt: Option<String>,
    #[arg(long)]
    pub observed_at: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub prompt_fingerprint: Option<String>,
    #[arg(long)]
    pub metadata_json: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long, default_value = "record")]
    pub external_kind: String,
    #[arg(long)]
    pub external_id: Option<String>,
    #[arg(long)]
    pub refresh: bool,
    #[arg(long = "evidence", value_name = "RECORD_TYPE:ID#CHUNK_OR_~QUOTE")]
    pub evidence: Vec<String>,
}

#[derive(Parser)]
pub struct EnrichPersonArgs {
    pub id: String,
    #[arg(long)]
    pub preferred_name: Option<String>,
    #[arg(long)]
    pub headline: Option<String>,
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub location: Option<String>,
    #[arg(long)]
    pub city: Option<String>,
    #[arg(long)]
    pub region: Option<String>,
    #[arg(long)]
    pub country: Option<String>,
    #[arg(long)]
    pub timezone: Option<String>,
    #[arg(long)]
    pub linkedin_url: Option<String>,
    #[arg(long)]
    pub website: Option<String>,
    #[arg(long)]
    pub important_dates_json: Option<String>,
    #[arg(long)]
    pub current_title: Option<String>,
    #[arg(long)]
    pub current_department: Option<String>,
    #[arg(long)]
    pub role_family: Option<String>,
    #[arg(long)]
    pub seniority: Option<String>,
    #[arg(long)]
    pub notes: Option<String>,
}

#[derive(Parser)]
pub struct EnrichOrganizationArgs {
    pub id: String,
    #[arg(long)]
    pub kind: Option<String>,
    #[arg(long)]
    pub domain: Option<String>,
    #[arg(long)]
    pub headline: Option<String>,
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub website: Option<String>,
    #[arg(long)]
    pub industry: Option<String>,
    #[arg(long)]
    pub location: Option<String>,
    #[arg(long)]
    pub hq_city: Option<String>,
    #[arg(long)]
    pub hq_region: Option<String>,
    #[arg(long)]
    pub hq_country: Option<String>,
    #[arg(long)]
    pub notes: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub prompt_fingerprint: Option<String>,
    #[arg(long)]
    pub canonical_name: Option<String>,
    #[arg(long)]
    pub one_line_description: Option<String>,
    #[arg(long)]
    pub category: Option<String>,
    #[arg(long)]
    pub why_it_matters: Option<String>,
    #[arg(long)]
    pub offerings_json: Option<String>,
    #[arg(long)]
    pub notable_people_json: Option<String>,
    #[arg(long)]
    pub suggested_tags_json: Option<String>,
    #[arg(long)]
    pub review_flags_json: Option<String>,
    #[arg(long)]
    pub source_urls_json: Option<String>,
    #[arg(long)]
    pub raw_enrichment_json: Option<String>,
    #[arg(long)]
    pub source: Option<String>,
}

#[derive(Parser)]
pub struct PromoteFactArgs {
    pub id: String,
    #[arg(long, default_value = "fact")]
    pub memory_kind: String,
}

#[derive(Parser)]
pub struct TagEnsureArgs {
    #[arg(long)]
    pub name: String,
    #[arg(long)]
    pub slug: Option<String>,
    #[arg(long)]
    pub color: Option<String>,
    #[arg(long)]
    pub description: Option<String>,
}

#[derive(Parser)]
pub struct TagAttachArgs {
    #[arg(long)]
    pub tag: String,
    #[arg(long, value_name = "KIND:ID")]
    pub record: String,
    #[arg(long)]
    pub source: Option<String>,
}

#[derive(Parser)]
pub struct ImportAuditArgs {
    #[arg(long, default_value_t = 100)]
    pub limit: usize,
}

#[derive(Parser)]
pub struct ImportParticipantsAuditArgs {
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long, default_value_t = 2)]
    pub min_count: usize,
    #[arg(long, default_value_t = 50)]
    pub limit: usize,
    #[arg(long)]
    pub fail_on_promote_candidates: bool,
}

#[derive(Parser)]
pub struct ImportParticipantsPromoteArgs {
    #[arg(long)]
    pub handle: String,
    #[arg(long)]
    pub full_name: String,
    #[arg(long)]
    pub headline: Option<String>,
    #[arg(long)]
    pub org: Option<String>,
    #[arg(long)]
    pub org_domain: Option<String>,
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long)]
    pub current: bool,
}

#[derive(Parser)]
pub struct ImportFinalizeArgs {
    #[arg(long, value_name = "KIND:ID")]
    pub record: String,
    /// Mark raw source text unavailable after a good-faith fetch attempt.
    #[arg(long)]
    pub raw_text_unavailable: bool,
    /// Mark the record as having no useful participants/entities to link.
    #[arg(long)]
    pub no_entities: bool,
    /// Mark the record as not belonging to a current project or task.
    #[arg(long)]
    pub no_project_or_task_link: bool,
    /// Mark the record as having no actionable tasks or durable memories.
    #[arg(long)]
    pub no_derived_actions: bool,
    /// Mark the record as having no structured facts worth extracting.
    #[arg(long)]
    pub no_extracted_facts: bool,
}

#[derive(Parser)]
pub struct RememberArgs {
    #[arg(long, default_value = "fact")]
    pub kind: String,
    #[arg(long)]
    pub claim: String,
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
    /// Source chunk evidence by index `record_type:01ABC#0` or by quote
    /// `record_type:01ABC~"a phrase from the chunk"`.
    #[arg(long = "evidence", value_name = "RECORD_TYPE:ID#CHUNK_OR_~QUOTE")]
    pub evidence: Vec<String>,
}

#[derive(Parser)]
pub struct SuggestProjectArgs {
    /// Proposed project name.
    #[arg(long)]
    pub title: String,
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub rationale: Option<String>,
    /// Cited evidence record, e.g. `--link interaction:01ABC` (repeatable).
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
}

#[derive(Parser)]
pub struct SuggestOrgArgs {
    /// Proposed organization name.
    #[arg(long)]
    pub title: String,
    #[arg(long)]
    pub domain: Option<String>,
    #[arg(long)]
    pub kind: Option<String>,
    #[arg(long)]
    pub rationale: Option<String>,
    /// Cited evidence record, e.g. `--link person:01ABC` (repeatable).
    #[arg(long = "link", value_name = "KIND:ID")]
    pub links: Vec<String>,
}

#[derive(Parser)]
pub struct SuggestListArgs {
    /// open | accepted | dismissed | all
    #[arg(long, default_value = "open")]
    pub status: String,
}

#[derive(Parser)]
pub struct SelfSetArgs {
    #[arg(long)]
    pub full_name: Option<String>,
    #[arg(long)]
    pub preferred_name: Option<String>,
    #[arg(long)]
    pub email: Vec<String>,
    #[arg(long)]
    pub phone: Vec<String>,
    #[arg(long)]
    pub headline: Option<String>,
    #[arg(long)]
    pub location: Option<String>,
}

#[derive(Parser)]
pub struct AssetTextSetArgs {
    pub asset_id: String,
    #[arg(long)]
    pub text: Option<String>,
    #[arg(long, value_name = "PATH")]
    pub text_file: Option<PathBuf>,
    #[arg(long, default_value = "manual")]
    pub source: String,
}

#[derive(Parser)]
pub struct EnsureSourceArgs {
    #[arg(long)]
    pub slug: String,
    #[arg(long)]
    pub name: String,
    #[arg(long)]
    pub description: Option<String>,
}
