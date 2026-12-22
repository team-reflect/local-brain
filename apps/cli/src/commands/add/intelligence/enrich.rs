use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use super::report_written;
use crate::commands::add::affiliation::{upsert_affiliation, AffiliateArgs};
use crate::commands::add::identity::{insert_record_provenance, source_id, RecordProvenanceWrite};
use crate::commands::add::links::replace_chunks;
use crate::commands::add::text::{normalize_domain, normalize_optional};
use crate::commands::add::{normalize_json, person_profile_text};
use crate::commands::now_iso;
use crate::commands::record_ref::require_record;
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// Inputs for `brain enrich person`.
///
/// Enrichment updates profile/cache fields and regenerates person search chunks
/// without creating a new person.
pub struct EnrichPersonArgs<'a> {
    pub id: &'a str,
    pub preferred_name: Option<&'a str>,
    pub headline: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub location: Option<&'a str>,
    pub city: Option<&'a str>,
    pub region: Option<&'a str>,
    pub country: Option<&'a str>,
    pub timezone: Option<&'a str>,
    pub linkedin_url: Option<&'a str>,
    pub website: Option<&'a str>,
    pub important_dates_json: Option<&'a str>,
    pub current_title: Option<&'a str>,
    pub current_department: Option<&'a str>,
    pub role_family: Option<&'a str>,
    pub seniority: Option<&'a str>,
    pub notes: Option<&'a str>,
}

/// Inputs for `brain enrich organization`.
///
/// Organization enrichment updates the canonical org row and can also write an
/// `organization_profiles` research artifact when model/profile fields are
/// present.
pub struct EnrichOrganizationArgs<'a> {
    pub id: &'a str,
    pub kind: Option<&'a str>,
    pub domain: Option<&'a str>,
    pub headline: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub website: Option<&'a str>,
    pub industry: Option<&'a str>,
    pub location: Option<&'a str>,
    pub hq_city: Option<&'a str>,
    pub hq_region: Option<&'a str>,
    pub hq_country: Option<&'a str>,
    pub notes: Option<&'a str>,
    pub model: Option<&'a str>,
    pub prompt_fingerprint: Option<&'a str>,
    pub canonical_name: Option<&'a str>,
    pub one_line_description: Option<&'a str>,
    pub category: Option<&'a str>,
    pub why_it_matters: Option<&'a str>,
    pub offerings_json: Option<&'a str>,
    pub notable_people_json: Option<&'a str>,
    pub suggested_tags_json: Option<&'a str>,
    pub review_flags_json: Option<&'a str>,
    pub source_urls_json: Option<&'a str>,
    pub raw_enrichment_json: Option<&'a str>,
    pub source_slug: Option<&'a str>,
}

struct NormalizedOrgProfileJson {
    offerings: Option<String>,
    notable_people: Option<String>,
    suggested_tags: Option<String>,
    review_flags: Option<String>,
    source_urls: Option<String>,
    raw_enrichment: Option<String>,
}

pub fn enrich_person(
    conn: &mut Connection,
    json_output: bool,
    args: EnrichPersonArgs,
) -> Result<(), CliError> {
    require_record(conn, "person", args.id)?;
    let important_dates_json = normalize_json(args.important_dates_json, "--important-dates-json")?;
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE people
         SET preferred_name = COALESCE(?2, preferred_name),
             headline = COALESCE(?3, headline),
             summary = COALESCE(?4, summary),
             location = COALESCE(?5, location),
             city = COALESCE(?6, city),
             region = COALESCE(?7, region),
             country = COALESCE(?8, country),
             timezone = COALESCE(?9, timezone),
             linkedin_url = COALESCE(?10, linkedin_url),
             website = COALESCE(?11, website),
             important_dates_json = COALESCE(?12, important_dates_json),
             current_title = COALESCE(?13, current_title),
             current_department = COALESCE(?14, current_department),
             role_family = COALESCE(?15, role_family),
             seniority = COALESCE(?16, seniority),
             notes = COALESCE(?17, notes),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1",
        params![
            args.id,
            normalize_optional(args.preferred_name),
            normalize_optional(args.headline),
            normalize_optional(args.summary),
            normalize_optional(args.location),
            normalize_optional(args.city),
            normalize_optional(args.region),
            normalize_optional(args.country),
            normalize_optional(args.timezone),
            normalize_optional(args.linkedin_url),
            normalize_optional(args.website),
            important_dates_json,
            normalize_optional(args.current_title),
            normalize_optional(args.current_department),
            normalize_optional(args.role_family),
            normalize_optional(args.seniority),
            normalize_optional(args.notes),
        ],
    )?;
    if [
        args.current_title,
        args.current_department,
        args.role_family,
        args.seniority,
    ]
    .into_iter()
    .any(|value| normalize_optional(value).is_some())
    {
        write_role_to_current_affiliation(&tx, &args)?;
    }
    let text = person_profile_text(&tx, args.id)?;
    let count = replace_chunks(&tx, "person", args.id, &text)?;
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: "person",
            record_id: args.id,
            provenance_kind: "enriched",
            source_id: None,
            original_path: None,
            original_url: None,
            model: None,
            prompt_fingerprint: None,
            metadata_json: None,
        },
    )?;
    tx.commit()?;
    report_written(json_output, "person", args.id, count)
}

/// Carry the person's enriched role onto their current affiliation, if any. The
/// `people` role columns are a cache that every affiliation write recomputes, so an
/// enrichment stored only there would be lost.
fn write_role_to_current_affiliation(
    conn: &Connection,
    args: &EnrichPersonArgs,
) -> Result<(), CliError> {
    let person_id = args.id;
    let current: Option<(String, String, bool)> = conn
        .query_row(
            "SELECT id, organization_id, is_primary FROM affiliations
             WHERE person_id = ?1 AND is_current = 1",
            params![person_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((mut affiliation_id, organization_id, is_primary)) = current else {
        return Ok(());
    };
    let (title, mut department, mut role_family, mut seniority): (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT current_title, current_department, role_family, seniority
         FROM people WHERE id = ?1",
        params![person_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;

    // (person, organization, title) is unique, so when that title is already
    // recorded at this employer its own row becomes the current one.
    let titled_id: Option<String> = conn
        .query_row(
            "SELECT id FROM affiliations
             WHERE person_id = ?1 AND organization_id = ?2 AND title = ?3 AND id <> ?4",
            params![person_id, organization_id, title, affiliation_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(titled_id) = titled_id {
        upsert_affiliation(
            conn,
            AffiliateArgs {
                person_id,
                organization_id: &organization_id,
                title: title.as_deref(),
                department: None,
                role: None,
                role_family: None,
                seniority: None,
                is_current: true,
                is_primary,
            },
        )?;
        affiliation_id = titled_id;
        // That row keeps its own details: the cached ones describe the role left.
        department = args.current_department.map(str::to_string);
        role_family = args.role_family.map(str::to_string);
        seniority = args.seniority.map(str::to_string);
    }
    conn.execute(
        "UPDATE affiliations
         SET title = COALESCE(?2, title),
             department = COALESCE(?3, department),
             role_family = COALESCE(?4, role_family),
             seniority = COALESCE(?5, seniority),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1",
        params![
            affiliation_id,
            normalize_optional(title.as_deref()),
            normalize_optional(department.as_deref()),
            normalize_optional(role_family.as_deref()),
            normalize_optional(seniority.as_deref()),
        ],
    )?;
    Ok(())
}

pub fn enrich_organization(
    conn: &mut Connection,
    json_output: bool,
    args: EnrichOrganizationArgs,
) -> Result<(), CliError> {
    require_record(conn, "organization", args.id)?;
    let profile_json = NormalizedOrgProfileJson {
        offerings: normalize_json(args.offerings_json, "--offerings-json")?,
        notable_people: normalize_json(args.notable_people_json, "--notable-people-json")?,
        suggested_tags: normalize_json(args.suggested_tags_json, "--suggested-tags-json")?,
        review_flags: normalize_json(args.review_flags_json, "--review-flags-json")?,
        source_urls: normalize_json(args.source_urls_json, "--source-urls-json")?,
        raw_enrichment: normalize_json(args.raw_enrichment_json, "--raw-enrichment-json")?,
    };
    let domain = normalize_domain(args.domain);
    let source_id = source_id(conn, args.source_slug)?;
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE organizations
         SET kind = COALESCE(?2, kind),
             domain = COALESCE(?3, domain),
             headline = COALESCE(?4, headline),
             summary = COALESCE(?5, summary),
             website = COALESCE(?6, website),
             industry = COALESCE(?7, industry),
             location = COALESCE(?8, location),
             hq_city = COALESCE(?9, hq_city),
             hq_region = COALESCE(?10, hq_region),
             hq_country = COALESCE(?11, hq_country),
             notes = COALESCE(?12, notes),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1",
        params![
            args.id,
            normalize_optional(args.kind),
            domain,
            normalize_optional(args.headline),
            normalize_optional(args.summary),
            normalize_optional(args.website),
            normalize_optional(args.industry),
            normalize_optional(args.location),
            normalize_optional(args.hq_city),
            normalize_optional(args.hq_region),
            normalize_optional(args.hq_country),
            normalize_optional(args.notes),
        ],
    )?;
    let org_count = replace_chunks(
        &tx,
        "organization",
        args.id,
        &organization_profile_text(&tx, args.id)?,
    )?;
    let profile_id = if has_profile_fields(&args) {
        Some(upsert_organization_profile(
            &tx,
            args.id,
            &args,
            source_id.as_deref(),
            profile_json,
        )?)
    } else {
        None
    };
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: "organization",
            record_id: args.id,
            provenance_kind: "enriched",
            source_id: source_id.as_deref(),
            original_path: None,
            original_url: args.website,
            model: args.model,
            prompt_fingerprint: args.prompt_fingerprint,
            metadata_json: None,
        },
    )?;
    tx.commit()?;
    if json_output {
        print_json(&json!({
            "kind": "organization",
            "id": args.id,
            "chunkCount": org_count,
            "profileId": profile_id,
        }))
    } else {
        println!("organization {} ({org_count} chunks)", args.id);
        if let Some(profile_id) = profile_id {
            println!("organization_profile {profile_id}");
        }
        Ok(())
    }
}

fn organization_profile_text(conn: &Connection, id: &str) -> Result<String, CliError> {
    conn.query_row(
        "SELECT trim(
            COALESCE(name, '') || ' ' ||
            COALESCE(kind, '') || ' ' ||
            COALESCE(domain, '') || ' ' ||
            COALESCE(headline, '') || ' ' ||
            COALESCE(summary, '') || ' ' ||
            COALESCE(website, '') || ' ' ||
            COALESCE(industry, '') || ' ' ||
            COALESCE(location, '') || ' ' ||
            COALESCE(hq_city, '') || ' ' ||
            COALESCE(hq_region, '') || ' ' ||
            COALESCE(hq_country, '') || ' ' ||
            COALESCE(notes, '')
         ) FROM organizations WHERE id = ?1",
        params![id],
        |row| row.get::<_, String>(0),
    )
    .map_err(CliError::from)
}

fn has_profile_fields(args: &EnrichOrganizationArgs<'_>) -> bool {
    args.model.is_some()
        || args.prompt_fingerprint.is_some()
        || args.canonical_name.is_some()
        || args.one_line_description.is_some()
        || args.category.is_some()
        || args.why_it_matters.is_some()
        || args.offerings_json.is_some()
        || args.notable_people_json.is_some()
        || args.suggested_tags_json.is_some()
        || args.review_flags_json.is_some()
        || args.source_urls_json.is_some()
        || args.raw_enrichment_json.is_some()
}

fn upsert_organization_profile(
    conn: &Connection,
    organization_id: &str,
    args: &EnrichOrganizationArgs<'_>,
    source_id: Option<&str>,
    profile_json: NormalizedOrgProfileJson,
) -> Result<String, CliError> {
    let normalized_prompt = normalize_optional(args.prompt_fingerprint);
    let existing = match normalized_prompt.as_deref() {
        Some(ref prompt) => conn
            .query_row(
                "SELECT id FROM organization_profiles
                 WHERE organization_id = ?1 AND prompt_fingerprint = ?2
                 LIMIT 1",
                params![organization_id, prompt],
                |row| row.get::<_, String>(0),
            )
            .optional()?,
        None => conn
            .query_row(
                "SELECT id FROM organization_profiles
                 WHERE organization_id = ?1 AND prompt_fingerprint IS NULL
                 LIMIT 1",
                params![organization_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?,
    };
    let researched_at = now_iso(conn)?;
    let id = match existing {
        Some(id) => {
            conn.execute(
                "UPDATE organization_profiles
                 SET model = COALESCE(?2, model),
                     prompt_fingerprint = COALESCE(?3, prompt_fingerprint),
                     canonical_name = COALESCE(?4, canonical_name),
                     website = COALESCE(?5, website),
                     one_line_description = COALESCE(?6, one_line_description),
                     category = COALESCE(?7, category),
                     why_it_matters = COALESCE(?8, why_it_matters),
                     offerings_json = COALESCE(?9, offerings_json),
                     notable_people_json = COALESCE(?10, notable_people_json),
                     suggested_tags_json = COALESCE(?11, suggested_tags_json),
                     review_flags_json = COALESCE(?12, review_flags_json),
                     source_urls_json = COALESCE(?13, source_urls_json),
                     raw_enrichment_json = COALESCE(?14, raw_enrichment_json),
                     researched_at = ?15,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    id,
                    normalize_optional(args.model),
                    normalized_prompt.as_deref(),
                    normalize_optional(args.canonical_name),
                    normalize_optional(args.website),
                    normalize_optional(args.one_line_description),
                    normalize_optional(args.category),
                    normalize_optional(args.why_it_matters),
                    profile_json.offerings,
                    profile_json.notable_people,
                    profile_json.suggested_tags,
                    profile_json.review_flags,
                    profile_json.source_urls,
                    profile_json.raw_enrichment,
                    researched_at,
                ],
            )?;
            id
        }
        None => {
            let id = new_id();
            conn.execute(
                "INSERT INTO organization_profiles
                   (id, organization_id, model, prompt_fingerprint, canonical_name,
                    website, one_line_description, category, why_it_matters,
                    offerings_json, notable_people_json, suggested_tags_json,
                    review_flags_json, source_urls_json, raw_enrichment_json, researched_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
                params![
                    id,
                    organization_id,
                    normalize_optional(args.model),
                    normalized_prompt.as_deref(),
                    normalize_optional(args.canonical_name),
                    normalize_optional(args.website),
                    normalize_optional(args.one_line_description),
                    normalize_optional(args.category),
                    normalize_optional(args.why_it_matters),
                    profile_json.offerings,
                    profile_json.notable_people,
                    profile_json.suggested_tags,
                    profile_json.review_flags,
                    profile_json.source_urls,
                    profile_json.raw_enrichment,
                    researched_at,
                ],
            )?;
            id
        }
    };
    let text = conn.query_row(
        "SELECT trim(
            COALESCE(canonical_name, '') || ' ' ||
            COALESCE(website, '') || ' ' ||
            COALESCE(one_line_description, '') || ' ' ||
            COALESCE(category, '') || ' ' ||
            COALESCE(why_it_matters, '') || ' ' ||
            COALESCE(offerings_json, '') || ' ' ||
            COALESCE(notable_people_json, '') || ' ' ||
            COALESCE(suggested_tags_json, '') || ' ' ||
            COALESCE(review_flags_json, '') || ' ' ||
            COALESCE(source_urls_json, '')
         ) FROM organization_profiles WHERE id = ?1",
        params![id],
        |row| row.get::<_, String>(0),
    )?;
    replace_chunks(conn, "organization_profile", &id, &text)?;
    insert_record_provenance(
        conn,
        RecordProvenanceWrite {
            record_type: "organization_profile",
            record_id: &id,
            provenance_kind: "enriched",
            source_id,
            original_path: None,
            original_url: args.website,
            model: args.model,
            prompt_fingerprint: args.prompt_fingerprint,
            metadata_json: args.raw_enrichment_json,
        },
    )?;
    Ok(id)
}
