use clap::{Parser, Subcommand};

#[derive(Subcommand)]
pub enum RepairCommand {
    /// Move an email handle between people.
    #[command(name = "person-email")]
    PersonEmail {
        #[command(subcommand)]
        what: RepairPersonEmailCommand,
    },
    /// Move a phone handle between people.
    #[command(name = "person-phone")]
    PersonPhone {
        #[command(subcommand)]
        what: RepairPersonPhoneCommand,
    },
    /// Relink unresolved participant rows.
    Participants {
        #[command(subcommand)]
        what: RepairParticipantsCommand,
    },
    /// Repair the rebuildable universal chunk projection.
    Chunks {
        #[command(subcommand)]
        what: RepairChunksCommand,
    },
}

#[derive(Subcommand)]
pub enum RepairChunksCommand {
    /// Preview/apply removal of byte-identical chunks within each record.
    #[command(name = "dedupe-exact")]
    DedupeExact(RepairExactChunksArgs),
}

#[derive(Subcommand)]
pub enum RepairPersonEmailCommand {
    /// Move one email from one person to another.
    Move(RepairPersonEmailMoveArgs),
}

#[derive(Subcommand)]
pub enum RepairPersonPhoneCommand {
    /// Move one phone from one person to another.
    Move(RepairPersonPhoneMoveArgs),
}

#[derive(Subcommand)]
pub enum RepairParticipantsCommand {
    /// Relink unresolved participants with a handle to a person.
    Relink(RepairParticipantsRelinkArgs),
}

#[derive(Subcommand)]
pub enum MergeCommand {
    /// Merge one duplicate person into another.
    Person(MergePersonArgs),
}

#[derive(Subcommand)]
pub enum ArchiveCommand {
    /// Archive one person.
    Person(ArchiveRecordArgs),
    /// Archive one organization.
    Organization(ArchiveRecordArgs),
    /// Archive one interaction.
    Interaction(ArchiveOptionalReasonArgs),
    /// Archive one document.
    Document(ArchiveOptionalReasonArgs),
}

#[derive(Subcommand)]
pub enum PersonCommand {
    /// Rename the canonical full name.
    Rename(PersonRenameArgs),
    /// Maintain email handles.
    Email {
        #[command(subcommand)]
        what: PersonEmailCommand,
    },
    /// Maintain phone handles.
    Phone {
        #[command(subcommand)]
        what: PersonPhoneCommand,
    },
}

#[derive(Subcommand)]
pub enum PersonEmailCommand {
    /// Add an email handle to a person.
    Add(PersonEmailArgs),
    /// Remove an email handle from a person.
    Remove(PersonEmailArgs),
}

#[derive(Subcommand)]
pub enum PersonPhoneCommand {
    /// Add a phone handle to a person.
    Add(PersonPhoneArgs),
    /// Remove a phone handle from a person.
    Remove(PersonPhoneArgs),
}

#[derive(Parser)]
pub struct RepairPersonEmailMoveArgs {
    #[arg(long)]
    pub email: String,
    #[arg(long = "from")]
    pub from_person: String,
    #[arg(long = "to")]
    pub to_person: String,
    #[arg(long)]
    pub relink_participants: bool,
}

#[derive(Parser)]
pub struct RepairPersonPhoneMoveArgs {
    #[arg(long)]
    pub phone: String,
    #[arg(long = "from")]
    pub from_person: String,
    #[arg(long = "to")]
    pub to_person: String,
    #[arg(long)]
    pub relink_participants: bool,
}

#[derive(Parser)]
pub struct RepairParticipantsRelinkArgs {
    #[arg(long)]
    pub handle: String,
    #[arg(long)]
    pub person: String,
    #[arg(long)]
    pub from_person: Option<String>,
    #[arg(long)]
    pub force: bool,
}

#[derive(Parser)]
pub struct RepairExactChunksArgs {
    /// Restrict repair to a record (`kind:id`); repeatable. Omit to scan all chunks.
    #[arg(long = "record", value_name = "KIND:ID")]
    pub records: Vec<String>,
    /// Apply the repair. Without this flag the command is preview-only.
    #[arg(long)]
    pub apply: bool,
}

#[derive(Parser)]
pub struct MergePersonArgs {
    #[arg(long = "from")]
    pub from_person: String,
    #[arg(long = "to")]
    pub to_person: String,
    #[arg(long)]
    pub dry_run: bool,
    #[arg(long)]
    pub reason: Option<String>,
}

#[derive(Parser)]
pub struct ArchiveRecordArgs {
    pub id: String,
    #[arg(long)]
    pub reason: String,
}

#[derive(Parser)]
pub struct ArchiveOptionalReasonArgs {
    pub id: String,
    #[arg(long)]
    pub reason: Option<String>,
}

#[derive(Parser)]
pub struct UnlinkArgs {
    #[arg(value_name = "KIND:ID")]
    pub left: String,
    #[arg(value_name = "KIND:ID")]
    pub right: String,
    #[arg(long)]
    pub reason: String,
    /// Optional relationship kind to disambiguate when unlinking two people with multiple relationships.
    #[arg(long)]
    pub kind: Option<String>,
    /// Optional exact person_relationships.id to disambiguate when unlinking two people.
    #[arg(long)]
    pub relationship_id: Option<String>,
}

#[derive(Parser)]
pub struct PersonRenameArgs {
    pub id: String,
    #[arg(long)]
    pub full_name: String,
}

#[derive(Parser)]
pub struct PersonEmailArgs {
    pub id: String,
    #[arg(long)]
    pub email: String,
}

#[derive(Parser)]
pub struct PersonPhoneArgs {
    pub id: String,
    #[arg(long)]
    pub phone: String,
}
