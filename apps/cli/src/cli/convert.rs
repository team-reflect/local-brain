//! Borrow each clap arg struct into its `commands`-layer twin.
//!
//! The clap structs own `String`/`Vec<String>`; the command functions take
//! borrowed `&str`/`&[T]`, so keeping the conversion here keeps `cli::run`
//! focused as a dispatch table. Methods that parse `--link`/`--evidence` or
//! resolve `--text(-file)` are fallible and return `Result`.

use super::args::*;
use crate::commands::{
    add, embed as embed_cmd, parse_evidence_refs, parse_links, read, report,
    resolve_optional_payload, resolve_optional_text, resolve_text, source,
};
use crate::error::CliError;

impl AddPersonArgs {
    pub fn to_command(&self) -> add::AddPersonArgs<'_> {
        add::AddPersonArgs {
            full_name: &self.full_name,
            preferred_name: self.preferred_name.as_deref(),
            emails: self.email.iter().map(String::as_str).collect(),
            phones: self.phone.iter().map(String::as_str).collect(),
            headline: self.headline.as_deref(),
            location: self.location.as_deref(),
            summary: self.summary.as_deref(),
            notes: self.notes.as_deref(),
            source_slug: self.source.as_deref(),
            external_kind: &self.external_kind,
            external_id: self.external_id.as_deref(),
            original_url: self.original_url.as_deref(),
            allow_duplicate: self.allow_duplicate,
            org: self.org.as_deref(),
            org_domain: self.org_domain.as_deref(),
            title: self.title.as_deref(),
            role: self.role.as_deref(),
            current: self.current,
        }
    }
}

impl AddPersonFromEmailArgs {
    pub fn to_command(&self) -> add::AddPersonFromEmailArgs<'_> {
        add::AddPersonFromEmailArgs {
            full_name: &self.full_name,
            email: &self.email,
            source_slug: self.source.as_deref(),
            external_id: self.external_id.as_deref(),
            headline: self.headline.as_deref(),
            phone: self.phone.as_deref(),
            location: self.location.as_deref(),
            org: self.org.as_deref(),
            org_domain: self.org_domain.as_deref(),
            title: self.title.as_deref(),
            current: self.current,
        }
    }
}

impl AddRelationshipArgs {
    pub fn to_command(&self) -> add::AddRelationshipArgs<'_> {
        add::AddRelationshipArgs {
            from: &self.from,
            to: &self.to,
            kind: &self.kind,
            direction: self.direction.as_deref(),
            strength: self.strength,
            confidence: self.confidence,
            started_on: self.started_on.as_deref(),
            ended_on: self.ended_on.as_deref(),
            notes: self.notes.as_deref(),
            source_slug: self.source.as_deref(),
            evidence: self.evidence.as_deref(),
        }
    }
}

impl AddAssetArgs {
    pub fn to_command(&self) -> Result<add::AddAssetArgs<'_>, CliError> {
        Ok(add::AddAssetArgs {
            file: &self.file,
            kind: &self.kind,
            mime_type: self.mime_type.as_deref(),
            original_filename: self.original_filename.as_deref(),
            original_url: self.original_url.as_deref(),
            text: resolve_optional_text(self.text.as_deref(), self.text_file.as_deref())?,
            text_source: &self.text_source,
            role: &self.role,
            caption: self.caption.as_deref(),
            links: parse_links(&self.links)?,
            allow_duplicate: self.allow_duplicate,
        })
    }
}

impl AddDocumentArgs {
    pub fn to_command(&self) -> Result<add::AddDocumentArgs<'_>, CliError> {
        Ok(add::AddDocumentArgs {
            title: self.title.as_deref(),
            kind: self.kind.as_deref(),
            body: resolve_text(self.text.as_deref(), self.text_file.as_deref())?,
            source_slug: self.source.as_deref(),
            external_kind: &self.external_kind,
            external_id: self.external_id.as_deref(),
            original_path: self.original_path.as_deref(),
            original_url: self.original_url.as_deref(),
            links: parse_links(&self.links)?,
            allow_duplicate: self.allow_duplicate,
        })
    }
}

impl AddInteractionArgs {
    pub fn to_command(&self) -> Result<add::AddInteractionArgs<'_>, CliError> {
        Ok(add::AddInteractionArgs {
            title: self.title.as_deref(),
            kind: &self.kind,
            occurred_at: self.occurred_at.as_deref(),
            ended_at: self.ended_at.as_deref(),
            location: self.location.as_deref(),
            source_slug: self.source.as_deref(),
            external_kind: &self.external_kind,
            external_id: self.external_id.as_deref(),
            original_url: self.original_url.as_deref(),
            summary: self.summary.as_deref(),
            body: resolve_optional_text(self.text.as_deref(), self.text_file.as_deref())?,
            metadata_json: resolve_optional_payload(
                self.metadata_json.as_deref(),
                self.metadata_json_file.as_deref(),
                "--metadata-json",
                "--metadata-json-file",
            )?,
            event_json: resolve_optional_payload(
                self.event_json.as_deref(),
                self.event_json_file.as_deref(),
                "--event-json",
                "--event-json-file",
            )?,
            links: parse_links(&self.links)?,
            raw_participants: self.participants.iter().map(String::as_str).collect(),
            self_participants: self.self_participants.iter().map(String::as_str).collect(),
            allow_duplicate: self.allow_duplicate,
            replace_body: self.replace_body,
            refresh: self.refresh,
            strip_quoted_replies: self.strip_quoted_replies,
        })
    }
}

impl AddOrganizationArgs {
    pub fn to_command(&self) -> add::AddOrganizationArgs<'_> {
        add::AddOrganizationArgs {
            name: &self.name,
            kind: self.kind.as_deref(),
            domain: self.domain.as_deref(),
            headline: self.headline.as_deref(),
            location: self.location.as_deref(),
            summary: self.summary.as_deref(),
            website: self.website.as_deref(),
            industry: self.industry.as_deref(),
            hq_city: self.hq_city.as_deref(),
            hq_region: self.hq_region.as_deref(),
            hq_country: self.hq_country.as_deref(),
            notes: self.notes.as_deref(),
            source_slug: self.source.as_deref(),
            external_kind: &self.external_kind,
            external_id: self.external_id.as_deref(),
            original_url: self.original_url.as_deref(),
            allow_duplicate: self.allow_duplicate,
        }
    }
}

impl AddProjectArgs {
    pub fn to_command(&self) -> Result<add::AddProjectArgs<'_>, CliError> {
        Ok(add::AddProjectArgs {
            name: &self.name,
            status: &self.status,
            kind: self.kind.as_deref(),
            summary: self.summary.as_deref(),
            notes: self.notes.as_deref(),
            started_on: self.started_on.as_deref(),
            target_date: self.target_date.as_deref(),
            source_slug: self.source.as_deref(),
            external_kind: &self.external_kind,
            external_id: self.external_id.as_deref(),
            original_url: self.original_url.as_deref(),
            links: parse_links(&self.links)?,
            allow_duplicate: self.allow_duplicate,
        })
    }
}

impl AddTaskArgs {
    pub fn to_command(&self) -> Result<add::AddTaskArgs<'_>, CliError> {
        Ok(add::AddTaskArgs {
            title: &self.title,
            description: None,
            status: &self.status,
            priority: None,
            due_at: self.due_at.as_deref(),
            scheduled_for: None,
            project_id: None,
            links: parse_links(&self.links)?,
            evidence: parse_evidence_refs(&self.evidence)?,
            assignee_ids: self.assignee.clone(),
        })
    }
}

impl UpdateTaskArgs {
    pub fn to_command(&self) -> Result<add::UpdateTaskArgs<'_>, CliError> {
        Ok(add::UpdateTaskArgs {
            id: &self.id,
            title: self.title.as_deref(),
            description: self.description.as_deref(),
            status: self.status.as_deref(),
            priority: None,
            due_at: self.due_at.as_deref(),
            scheduled_for: self.scheduled_for.as_deref(),
            project_id: None,
            links: parse_links(&self.links)?,
            evidence: parse_evidence_refs(&self.evidence)?,
            require_evidence: true,
        })
    }
}

impl CompleteTaskArgs {
    pub fn to_command(&self) -> Result<add::CompleteTaskArgs<'_>, CliError> {
        Ok(add::CompleteTaskArgs {
            id: &self.id,
            evidence: parse_evidence_refs(&self.evidence)?,
            require_evidence: true,
        })
    }
}

impl AddTranscriptArgs {
    pub fn to_command(&self) -> Result<add::AddTranscriptArgs<'_>, CliError> {
        Ok(add::AddTranscriptArgs {
            interaction_id: &self.interaction,
            body: resolve_text(self.text.as_deref(), self.text_file.as_deref())?,
            format: &self.format,
            language: self.language.as_deref(),
            segments_json: self.segments_json.as_deref(),
            recording_url: self.recording_url.as_deref(),
            storage_path: self.storage_path.as_deref(),
            source_slug: self.source.as_deref(),
            external_kind: &self.external_kind,
            external_id: self.external_id.as_deref(),
            transcribed_by: self.transcribed_by.as_deref(),
            transcribed_at: self.transcribed_at.as_deref(),
            metadata_json: self.metadata_json.as_deref(),
        })
    }
}

impl AddAiNoteArgs {
    pub fn to_command(&self) -> Result<add::AddAiNoteArgs<'_>, CliError> {
        Ok(add::AddAiNoteArgs {
            kind: &self.kind,
            interaction_id: self.interaction.as_deref(),
            document_id: self.document.as_deref(),
            subject: self.subject.as_deref(),
            title: self.title.as_deref(),
            content: resolve_text(self.text.as_deref(), self.text_file.as_deref())?,
            content_format: &self.content_format,
            model: self.model.as_deref(),
            prompt_fingerprint: self.prompt_fingerprint.as_deref(),
            source_slug: self.source.as_deref(),
            metadata_json: self.metadata_json.as_deref(),
            evidence: parse_evidence_refs(&self.evidence)?,
            upsert: self.upsert,
        })
    }
}

impl AddFactArgs {
    pub fn to_command(&self) -> Result<add::AddFactArgs<'_>, CliError> {
        Ok(add::AddFactArgs {
            subject: &self.subject,
            key: &self.key,
            value_text: self.value_text.as_deref(),
            value_json: self.value_json.as_deref(),
            confidence: self.confidence,
            source_record: self.source_record.as_deref(),
            source_excerpt: self.source_excerpt.as_deref(),
            observed_at: self.observed_at.as_deref(),
            model: self.model.as_deref(),
            prompt_fingerprint: self.prompt_fingerprint.as_deref(),
            metadata_json: self.metadata_json.as_deref(),
            source_slug: self.source.as_deref(),
            external_kind: &self.external_kind,
            external_id: self.external_id.as_deref(),
            refresh: self.refresh,
            evidence: parse_evidence_refs(&self.evidence)?,
        })
    }
}

impl EnrichPersonArgs {
    pub fn to_command(&self) -> add::EnrichPersonArgs<'_> {
        add::EnrichPersonArgs {
            id: &self.id,
            preferred_name: self.preferred_name.as_deref(),
            headline: self.headline.as_deref(),
            summary: self.summary.as_deref(),
            location: self.location.as_deref(),
            city: self.city.as_deref(),
            region: self.region.as_deref(),
            country: self.country.as_deref(),
            timezone: self.timezone.as_deref(),
            linkedin_url: self.linkedin_url.as_deref(),
            website: self.website.as_deref(),
            important_dates_json: self.important_dates_json.as_deref(),
            current_title: self.current_title.as_deref(),
            current_department: self.current_department.as_deref(),
            role_family: self.role_family.as_deref(),
            seniority: self.seniority.as_deref(),
            notes: self.notes.as_deref(),
        }
    }
}

impl EnrichOrganizationArgs {
    pub fn to_command(&self) -> add::EnrichOrganizationArgs<'_> {
        add::EnrichOrganizationArgs {
            id: &self.id,
            kind: self.kind.as_deref(),
            domain: self.domain.as_deref(),
            headline: self.headline.as_deref(),
            summary: self.summary.as_deref(),
            website: self.website.as_deref(),
            industry: self.industry.as_deref(),
            location: self.location.as_deref(),
            hq_city: self.hq_city.as_deref(),
            hq_region: self.hq_region.as_deref(),
            hq_country: self.hq_country.as_deref(),
            notes: self.notes.as_deref(),
            model: self.model.as_deref(),
            prompt_fingerprint: self.prompt_fingerprint.as_deref(),
            canonical_name: self.canonical_name.as_deref(),
            one_line_description: self.one_line_description.as_deref(),
            category: self.category.as_deref(),
            why_it_matters: self.why_it_matters.as_deref(),
            offerings_json: self.offerings_json.as_deref(),
            notable_people_json: self.notable_people_json.as_deref(),
            suggested_tags_json: self.suggested_tags_json.as_deref(),
            review_flags_json: self.review_flags_json.as_deref(),
            source_urls_json: self.source_urls_json.as_deref(),
            raw_enrichment_json: self.raw_enrichment_json.as_deref(),
            source_slug: self.source.as_deref(),
        }
    }
}

impl PromoteFactArgs {
    pub fn to_command(&self) -> add::PromoteFactArgs<'_> {
        add::PromoteFactArgs {
            fact_id: &self.id,
            memory_kind: &self.memory_kind,
        }
    }
}

impl TagEnsureArgs {
    pub fn to_command(&self) -> add::TagEnsureArgs<'_> {
        add::TagEnsureArgs {
            name: &self.name,
            slug: self.slug.as_deref(),
            color: self.color.as_deref(),
            description: self.description.as_deref(),
        }
    }
}

impl TagAttachArgs {
    pub fn to_command(&self) -> add::TagAttachArgs<'_> {
        add::TagAttachArgs {
            tag: &self.tag,
            record: &self.record,
            source_slug: self.source.as_deref(),
        }
    }
}

impl ImportAuditArgs {
    pub fn to_command(&self) -> add::ImportAuditArgs {
        add::ImportAuditArgs { limit: self.limit }
    }
}

impl ImportParticipantsAuditArgs {
    pub fn to_command(&self) -> add::ParticipantAuditArgs<'_> {
        add::ParticipantAuditArgs {
            source_slug: self.source.as_deref(),
            min_count: self.min_count,
            limit: self.limit,
            fail_on_promote_candidates: self.fail_on_promote_candidates,
        }
    }
}

impl ImportParticipantsPromoteArgs {
    pub fn to_command(&self) -> add::ParticipantPromoteArgs<'_> {
        add::ParticipantPromoteArgs {
            handle: &self.handle,
            full_name: &self.full_name,
            headline: self.headline.as_deref(),
            org: self.org.as_deref(),
            org_domain: self.org_domain.as_deref(),
            title: self.title.as_deref(),
            current: self.current,
        }
    }
}

impl RepairPersonEmailMoveArgs {
    pub fn to_command(&self) -> add::PersonEmailMoveArgs<'_> {
        add::PersonEmailMoveArgs {
            email: &self.email,
            from_person_id: &self.from_person,
            to_person_id: &self.to_person,
            relink_participants: self.relink_participants,
        }
    }
}

impl RepairPersonPhoneMoveArgs {
    pub fn to_command(&self) -> add::PersonPhoneMoveArgs<'_> {
        add::PersonPhoneMoveArgs {
            phone: &self.phone,
            from_person_id: &self.from_person,
            to_person_id: &self.to_person,
            relink_participants: self.relink_participants,
        }
    }
}

impl RepairParticipantsRelinkArgs {
    pub fn to_command(&self) -> add::ParticipantRelinkArgs<'_> {
        add::ParticipantRelinkArgs {
            handle: &self.handle,
            person_id: &self.person,
            from_person_id: self.from_person.as_deref(),
            force: self.force,
        }
    }
}

impl RepairExactChunksArgs {
    pub fn to_command(&self) -> add::RepairExactChunksArgs<'_> {
        add::RepairExactChunksArgs {
            records: self.records.iter().map(String::as_str).collect(),
            apply: self.apply,
        }
    }
}

impl MergePersonArgs {
    pub fn to_command(&self) -> add::MergePersonArgs<'_> {
        add::MergePersonArgs {
            from_person_id: &self.from_person,
            to_person_id: &self.to_person,
            dry_run: self.dry_run,
            reason: self.reason.as_deref(),
        }
    }
}

impl ArchiveRecordArgs {
    pub fn to_command(&self, kind: add::ArchiveKind) -> add::ArchiveArgs<'_> {
        add::ArchiveArgs {
            kind,
            id: &self.id,
            reason: Some(&self.reason),
        }
    }
}

impl ArchiveOptionalReasonArgs {
    pub fn to_command(&self, kind: add::ArchiveKind) -> add::ArchiveArgs<'_> {
        add::ArchiveArgs {
            kind,
            id: &self.id,
            reason: self.reason.as_deref(),
        }
    }
}

impl UnlinkArgs {
    pub fn to_command(&self) -> add::UnlinkArgs<'_> {
        add::UnlinkArgs {
            left: &self.left,
            right: &self.right,
            reason: &self.reason,
            kind: self.kind.as_deref(),
            relationship_id: self.relationship_id.as_deref(),
        }
    }
}

impl PersonRenameArgs {
    pub fn to_command(&self) -> add::PersonRenameArgs<'_> {
        add::PersonRenameArgs {
            person_id: &self.id,
            full_name: &self.full_name,
        }
    }
}

impl PersonEmailArgs {
    pub fn to_command(&self) -> add::PersonContactArgs<'_> {
        add::PersonContactArgs {
            person_id: &self.id,
            value: &self.email,
        }
    }
}

impl PersonPhoneArgs {
    pub fn to_command(&self) -> add::PersonContactArgs<'_> {
        add::PersonContactArgs {
            person_id: &self.id,
            value: &self.phone,
        }
    }
}

impl ImportFinalizeArgs {
    pub fn to_command(&self) -> add::ImportFinalizeArgs<'_> {
        add::ImportFinalizeArgs {
            record: &self.record,
            raw_text_unavailable: self.raw_text_unavailable,
            no_entities: self.no_entities,
            no_project_or_task_link: self.no_project_or_task_link,
            no_derived_actions: self.no_derived_actions,
            no_extracted_facts: self.no_extracted_facts,
        }
    }
}

impl RememberArgs {
    pub fn to_command(&self) -> Result<add::RememberArgs<'_>, CliError> {
        Ok(add::RememberArgs {
            kind: &self.kind,
            claim: &self.claim,
            confidence: None,
            links: parse_links(&self.links)?,
            evidence: parse_evidence_refs(&self.evidence)?,
        })
    }
}

impl EmbedArgs {
    pub fn to_command(&self) -> embed_cmd::EmbedRunArgs {
        embed_cmd::EmbedRunArgs {
            batch_size: self.batch_size,
            limit: self.limit,
            rebuild: self.rebuild,
        }
    }
}

impl RetrieveArgs {
    pub fn to_command(&self) -> read::RetrieveArgs<'_> {
        read::RetrieveArgs {
            query: self.query.as_deref(),
            record_types: self.record_types.iter().map(String::as_str).collect(),
            kinds: self.kinds.iter().map(String::as_str).collect(),
            person: self.person.as_deref(),
            project: self.project.as_deref(),
            after: self.after.as_deref(),
            before: self.before.as_deref(),
            sort: &self.sort,
            limit: self.limit,
            max_per_record: self.max_per_record,
            lexical_only: self.lexical_only,
        }
    }
}

impl CalendarArgs {
    pub fn to_command(&self) -> Result<report::CalendarArgs<'_>, CliError> {
        Ok(report::CalendarArgs {
            after: self.after.as_deref(),
            before: self.before.as_deref(),
            limit: self.limit,
            query: self.query.as_deref(),
            source: report::CalendarSource::parse(&self.source)?,
        })
    }
}

impl GetRecordsArgs {
    pub fn to_command(&self) -> read::GetRecordsArgs<'_> {
        read::GetRecordsArgs {
            records: self.records.iter().map(String::as_str).collect(),
            chunk_ids: self.chunk_ids.iter().map(String::as_str).collect(),
            max_chars_per_record: self.max_chars_per_record,
        }
    }
}

impl IntroArgs {
    pub fn to_command(&self) -> read::IntroArgs<'_> {
        read::IntroArgs {
            target: &self.target,
            kind: self.kind.as_deref(),
            max_hops: self.max_hops,
            limit: self.limit,
        }
    }
}

impl AffiliateArgs {
    pub fn to_command(&self) -> add::AffiliateArgs<'_> {
        add::AffiliateArgs {
            person_id: &self.person,
            organization_id: &self.org,
            title: self.title.as_deref(),
            department: self.department.as_deref(),
            role: self.role.as_deref(),
            role_family: self.role_family.as_deref(),
            seniority: self.seniority.as_deref(),
            is_current: self.current,
            is_primary: self.primary,
        }
    }
}

impl SelfSetArgs {
    pub fn to_command(&self) -> add::SetSelfArgs<'_> {
        add::SetSelfArgs {
            full_name: self.full_name.as_deref(),
            preferred_name: self.preferred_name.as_deref(),
            emails: self.email.iter().map(String::as_str).collect(),
            phones: self.phone.iter().map(String::as_str).collect(),
            headline: self.headline.as_deref(),
            location: self.location.as_deref(),
        }
    }
}

impl SuggestProjectArgs {
    pub fn to_command(&self) -> Result<add::SuggestArgs<'_>, CliError> {
        Ok(add::SuggestArgs {
            kind: add::SuggestionKind::Project,
            title: &self.title,
            summary: self.summary.as_deref(),
            domain: None,
            org_kind: None,
            rationale: self.rationale.as_deref(),
            links: parse_links(&self.links)?,
        })
    }
}

impl SuggestOrgArgs {
    pub fn to_command(&self) -> Result<add::SuggestArgs<'_>, CliError> {
        Ok(add::SuggestArgs {
            kind: add::SuggestionKind::Organization,
            title: &self.title,
            summary: None,
            domain: self.domain.as_deref(),
            org_kind: self.kind.as_deref(),
            rationale: self.rationale.as_deref(),
            links: parse_links(&self.links)?,
        })
    }
}

impl EnsureSourceArgs {
    pub fn to_command(&self) -> source::EnsureSourceArgs<'_> {
        source::EnsureSourceArgs {
            slug: &self.slug,
            name: &self.name,
            description: self.description.as_deref(),
        }
    }
}
