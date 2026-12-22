use super::*;

fn person_args<'a>(
    full_name: &'a str,
    emails: Vec<&'a str>,
    phones: Vec<&'a str>,
    external_id: Option<&'a str>,
) -> AddPersonArgs<'a> {
    AddPersonArgs {
        full_name,
        preferred_name: None,
        emails,
        phones,
        headline: None,
        location: None,
        summary: None,
        notes: None,
        source_slug: Some("manual"),
        external_kind: "contact",
        external_id,
        original_url: None,
        allow_duplicate: false,
        org: None,
        org_domain: None,
        title: None,
        role: None,
        current: false,
    }
}

fn single_person_id(conn: &Connection, full_name: &str) -> String {
    conn.query_row(
        "SELECT id FROM people WHERE full_name = ?1 LIMIT 1",
        params![full_name],
        |row| row.get::<_, String>(0),
    )
    .unwrap()
}

#[test]
fn set_self_creates_then_updates_single_self_row_with_handles() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    set_self(
        &mut conn,
        true,
        SetSelfArgs {
            full_name: Some("Alex MacCaw"),
            preferred_name: None,
            emails: vec!["alex@maccaw.org", "maccman@gmail.com"],
            phones: vec![],
            headline: None,
            location: None,
        },
    )
    .unwrap();
    let self_id: String = conn
        .query_row(
            "SELECT id FROM people WHERE is_self = 1 AND archived_at IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let email_handles: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails WHERE person_id = ?1",
            params![self_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(email_handles, 2, "both self addresses are registered");

    // A second `set` updates the SAME self row (no second self person) and fills
    // a newly provided field without disturbing the unique self invariant.
    set_self(
        &mut conn,
        true,
        SetSelfArgs {
            full_name: None,
            preferred_name: None,
            emails: vec![],
            phones: vec![],
            headline: Some("Founder"),
            location: None,
        },
    )
    .unwrap();
    let self_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM people WHERE is_self = 1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(self_rows, 1, "still exactly one self person");
    let headline: Option<String> = conn
        .query_row(
            "SELECT headline FROM people WHERE id = ?1",
            params![self_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(headline.as_deref(), Some("Founder"));
}

#[test]
fn set_self_does_not_stamp_an_email_another_person_owns() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Alice (a normal person) owns alice@example.com.
    add_person(
        &mut conn,
        true,
        person_args("Alice Owner", vec!["alice@example.com"], vec![], None),
    )
    .unwrap();

    // Setting self with Alice's address must NOT stamp it onto the self
    // primary_email, and must not attach a handle Alice already owns.
    set_self(
        &mut conn,
        true,
        SetSelfArgs {
            full_name: Some("Alex MacCaw"),
            preferred_name: None,
            emails: vec!["alice@example.com"],
            phones: vec![],
            headline: None,
            location: None,
        },
    )
    .unwrap();

    let self_primary: Option<String> = conn
        .query_row(
            "SELECT primary_email FROM people WHERE is_self = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        self_primary, None,
        "self must not claim an address another active person owns"
    );
    let owners: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT p.id)
             FROM people p
             LEFT JOIN person_emails pe ON pe.person_id = p.id
             WHERE p.archived_at IS NULL
               AND (lower(p.primary_email) = 'alice@example.com'
                    OR pe.normalized_email = 'alice@example.com')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owners, 1, "exactly one active person owns the email");
}

#[test]
fn set_self_without_name_and_no_existing_self_errors() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    let result = set_self(
        &mut conn,
        true,
        SetSelfArgs {
            full_name: None,
            preferred_name: None,
            emails: vec!["me@example.com"],
            phones: vec![],
            headline: None,
            location: None,
        },
    );
    assert!(
        result.is_err(),
        "creating a self person requires --full-name"
    );
}

#[test]
fn add_person_duplicate_path_rolls_back_on_late_failure() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Seed the active person via the new-person path (no external id yet).
    add_person(
        &mut conn,
        true,
        person_args("Robin Spencer", vec!["robin@example.com"], vec![], None),
    )
    .unwrap();
    let person_id = single_person_id(&conn, "Robin Spencer");

    // Force the final duplicate-path write (insert_external_identity) to fail
    // by removing its table. The earlier source-scoped lookup degrades to
    // "no match" gracefully, so the duplicate is still detected by email.
    conn.execute("DROP TABLE external_identities", []).unwrap();

    let result = add_person(
        &mut conn,
        true,
        // A new phone handle is written before the failing step.
        person_args(
            "Robin Spencer",
            vec!["robin@example.com"],
            vec!["+1 555 0103"],
            Some("ext-1"),
        ),
    );
    assert!(result.is_err(), "expected the missing-table write to error");

    let phone_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_phones WHERE person_id = ?1",
            params![person_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        phone_count, 0,
        "duplicate-path handle write must roll back when a later step fails"
    );
}

#[test]
fn duplicate_enrichment_keeps_single_primary_handle() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // New-person path: the first email and phone must be promoted to primary.
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer",
            vec!["robin@example.com"],
            vec!["+1 555 0100"],
            None,
        ),
    )
    .unwrap();
    let person_id = single_person_id(&conn, "Robin Spencer");

    let primary_emails = |conn: &Connection| -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM person_emails WHERE person_id = ?1 AND is_primary = 1",
            params![person_id],
            |row| row.get(0),
        )
        .unwrap()
    };
    let primary_phones = |conn: &Connection| -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM person_phones WHERE person_id = ?1 AND is_primary = 1",
            params![person_id],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(
        primary_emails(&conn),
        1,
        "new person gets one primary email"
    );
    assert_eq!(
        primary_phones(&conn),
        1,
        "new person gets one primary phone"
    );

    // Duplicate enrichment: a re-import that only adds secondary addresses
    // must not promote the new rows to primary. The brand-new address is
    // listed *first* so the batch's index-0 slot is a genuinely new row
    // (the buggy `index == 0` rule would flag it primary); the existing
    // primary trails it so the duplicate still resolves to this person.
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer",
            vec!["robin.work@example.com", "robin@example.com"],
            vec!["+1 555 0200", "+1 555 0100"],
            None,
        ),
    )
    .unwrap();

    let email_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails WHERE person_id = ?1",
            params![person_id],
            |row| row.get(0),
        )
        .unwrap();
    let phone_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_phones WHERE person_id = ?1",
            params![person_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(email_count, 2, "secondary email row was added");
    assert_eq!(phone_count, 2, "secondary phone row was added");
    assert_eq!(
        primary_emails(&conn),
        1,
        "duplicate enrichment must not create a second primary email"
    );
    assert_eq!(
        primary_phones(&conn),
        1,
        "duplicate enrichment must not create a second primary phone"
    );
}

#[test]
fn email_handles_preserve_display_value_and_store_normalized_lookup() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer",
            vec!["  Robin.Spencer@Example.COM  "],
            vec![],
            None,
        ),
    )
    .unwrap();
    let person_id = single_person_id(&conn, "Robin Spencer");

    let (primary_email, email, normalized_email): (Option<String>, String, String) = conn
        .query_row(
            "SELECT p.primary_email, pe.email, pe.normalized_email
             FROM people p
             JOIN person_emails pe ON pe.person_id = p.id
             WHERE p.id = ?1",
            params![person_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();

    assert_eq!(primary_email.as_deref(), Some("Robin.Spencer@Example.COM"));
    assert_eq!(email, "Robin.Spencer@Example.COM");
    assert_eq!(normalized_email, "robin.spencer@example.com");
}

#[test]
fn legacy_denormalized_primary_blocks_handle_promotion() {
    // A legacy person can carry only the denormalized people.primary_email /
    // people.primary_phone columns with no is_primary row in person_emails /
    // person_phones yet. Importing a new handle for such a person must not
    // promote it to primary, or the is_primary flag would point somewhere
    // other than the denormalized primary columns still record.
    let conn = brain_schema::open_in_memory().unwrap();
    let person_id = new_id();
    conn.execute(
        "INSERT INTO people (id, full_name, primary_email, primary_phone)
         VALUES (?1, 'Robin Spencer', 'robin@example.com', '+15550100')",
        params![person_id],
    )
    .unwrap();

    insert_person_handles(
        &conn,
        &person_id,
        &normalize_email_handles(["robin.work@example.com"]),
        &["+15550200".to_string()],
        None,
    )
    .unwrap();

    let primary_emails: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails WHERE person_id = ?1 AND is_primary = 1",
            params![person_id],
            |row| row.get(0),
        )
        .unwrap();
    let primary_phones: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_phones WHERE person_id = ?1 AND is_primary = 1",
            params![person_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        primary_emails, 0,
        "legacy denormalized primary_email must block promoting the imported email"
    );
    assert_eq!(
        primary_phones, 0,
        "legacy denormalized primary_phone must block promoting the imported phone"
    );
}

#[test]
fn legacy_denormalized_primary_syncs_to_handle_despite_formatting() {
    // The denormalized columns can carry a differently-cased email or a
    // differently-formatted phone than the imported (normalized) handles.
    // Promotion must match on the normalized form so the same address/number
    // gets is_primary = 1, keeping person_emails / person_phones in sync with
    // the legacy people.primary_email / people.primary_phone columns.
    let conn = brain_schema::open_in_memory().unwrap();
    let person_id = new_id();
    conn.execute(
        "INSERT INTO people (id, full_name, primary_email, primary_phone)
         VALUES (?1, 'Robin Spencer', 'Robin@Example.COM', '+1 (555) 010-0100')",
        params![person_id],
    )
    .unwrap();

    insert_person_handles(
        &conn,
        &person_id,
        &normalize_email_handles(["robin@example.com"]),
        &["+15550100100".to_string()],
        None,
    )
    .unwrap();

    let primary_email: Option<String> = conn
        .query_row(
            "SELECT email FROM person_emails
             WHERE person_id = ?1 AND is_primary = 1",
            params![person_id],
            |row| row.get(0),
        )
        .ok();
    assert_eq!(
        primary_email.as_deref(),
        Some("robin@example.com"),
        "case-insensitive primary_email match must sync the handle to primary"
    );

    let primary_phone: Option<String> = conn
        .query_row(
            "SELECT phone FROM person_phones
             WHERE person_id = ?1 AND is_primary = 1",
            params![person_id],
            |row| row.get(0),
        )
        .ok();
    assert_eq!(
        primary_phone.as_deref(),
        Some("+15550100100"),
        "differently-formatted primary_phone must still sync the handle to primary"
    );
}

#[test]
fn external_identity_dedupe_does_not_steal_another_persons_email() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Alice owns alice@example.com (external id ext-alice).
    add_person(
        &mut conn,
        true,
        person_args(
            "Alice Owner",
            vec!["alice@example.com"],
            vec![],
            Some("ext-alice"),
        ),
    )
    .unwrap();
    let alice_id = single_person_id(&conn, "Alice Owner");

    // Bob is a separate active person carrying external id ext-bob.
    add_person(
        &mut conn,
        true,
        person_args(
            "Bob Other",
            vec!["bob@example.com"],
            vec![],
            Some("ext-bob"),
        ),
    )
    .unwrap();
    let bob_id = single_person_id(&conn, "Bob Other");

    // Re-import ext-bob while supplying Alice's email. The external id now
    // conflicts with the incoming email and must stop before enrichment.
    let result = add_person(
        &mut conn,
        true,
        person_args(
            "Bob Other",
            vec!["alice@example.com"],
            vec![],
            Some("ext-bob"),
        ),
    );
    assert!(matches!(
        result,
        Err(CliError::ExternalIdentityConflict { .. })
    ));

    let bob_has_alice_email: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails
             WHERE person_id = ?1 AND normalized_email = 'alice@example.com'",
            params![bob_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        bob_has_alice_email, 0,
        "external-id dedupe must not attach an email owned by another person"
    );

    // The one-person-per-email invariant still holds: a single active person
    // owns alice@example.com, and it is Alice.
    let owners: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT p.id)
             FROM people p
             LEFT JOIN person_emails pe ON pe.person_id = p.id
             WHERE p.archived_at IS NULL
               AND (lower(p.primary_email) = 'alice@example.com'
                    OR pe.normalized_email = 'alice@example.com')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owners, 1, "exactly one active person may own the email");
    assert_ne!(alice_id, bob_id, "Alice and Bob are distinct people");
}

#[test]
fn add_person_reimport_after_archive_repoints_external_identity() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // First import: an active person carrying external id "ext-1".
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer",
            vec!["robin@example.com"],
            vec![],
            Some("ext-1"),
        ),
    )
    .unwrap();
    let archived_id = single_person_id(&conn, "Robin Spencer");
    conn.execute(
        "UPDATE people SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
        params![archived_id],
    )
    .unwrap();

    // Re-import the same external id with a distinct name/email so neither the
    // external-identity lookup (archived) nor the name/email fallback matches.
    // A fresh active person must be created.
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer Reborn",
            vec!["robin.reborn@example.com"],
            vec![],
            Some("ext-1"),
        ),
    )
    .unwrap();
    let active_id = single_person_id(&conn, "Robin Spencer Reborn");
    assert_ne!(active_id, archived_id, "expected a brand new active person");

    // The single (source, kind, external_id) identity row must now point at
    // the new active record, not the archived one.
    let identity_target: String = conn
        .query_row(
            "SELECT entity_id FROM external_identities
             WHERE entity_type = 'person' AND kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        identity_target, active_id,
        "archived re-import must re-point the external identity to the active record"
    );

    // A later import with the same live external id but a different
    // name/email is now rejected instead of silently enriching the wrong
    // person.
    let result = add_person(
        &mut conn,
        true,
        person_args(
            "Totally Different Name",
            vec!["different@example.com"],
            vec![],
            Some("ext-1"),
        ),
    );
    assert!(matches!(
        result,
        Err(CliError::ExternalIdentityConflict { .. })
    ));
    let active_people: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM people WHERE archived_at IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        active_people, 1,
        "a conflicting external-id re-import must not fork a third active person"
    );
}

#[test]
fn add_person_reimport_does_not_clobber_active_external_identity() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Two distinct active people; only the first owns external id "ext-1".
    add_person(
        &mut conn,
        true,
        person_args(
            "Alice Owner",
            vec!["alice@example.com"],
            vec![],
            Some("ext-1"),
        ),
    )
    .unwrap();
    let owner_id = single_person_id(&conn, "Alice Owner");

    // Re-importing "ext-1" while the owner is still active must dedupe onto the
    // owner and leave the identity row untouched (never re-point to anyone).
    add_person(
        &mut conn,
        true,
        person_args(
            "Alice Owner",
            vec!["alice@example.com"],
            vec![],
            Some("ext-1"),
        ),
    )
    .unwrap();
    let identity_target: String = conn
        .query_row(
            "SELECT entity_id FROM external_identities
             WHERE entity_type = 'person' AND kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        identity_target, owner_id,
        "an active external identity must not be re-pointed on re-import"
    );
}

#[test]
fn add_person_reimport_refreshes_external_identity_url_on_same_active_record() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // First import: an active person carrying external id "ext-1" but no URL.
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer",
            vec!["robin@example.com"],
            vec![],
            Some("ext-1"),
        ),
    )
    .unwrap();
    let person_id = single_person_id(&conn, "Robin Spencer");
    let stored_url: Option<String> = conn
        .query_row(
            "SELECT url FROM external_identities
             WHERE entity_type = 'person' AND kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored_url, None, "first import should leave the URL null");

    // Re-import the same external id (dedupes onto the same active person) now
    // carrying an original URL. The duplicate path must fill the null URL.
    add_person(
        &mut conn,
        true,
        AddPersonArgs {
            original_url: Some("https://example.com/robin"),
            ..person_args(
                "Robin Spencer",
                vec!["robin@example.com"],
                vec![],
                Some("ext-1"),
            )
        },
    )
    .unwrap();
    let same_person = single_person_id(&conn, "Robin Spencer");
    assert_eq!(same_person, person_id, "re-import must dedupe, not fork");
    let filled_url: Option<String> = conn
        .query_row(
            "SELECT url FROM external_identities
             WHERE entity_type = 'person' AND kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        filled_url.as_deref(),
        Some("https://example.com/robin"),
        "duplicate re-import must fill a previously null external-identity URL"
    );

    // A later re-import with a changed URL must refresh the stored value.
    add_person(
        &mut conn,
        true,
        AddPersonArgs {
            original_url: Some("https://example.com/robin-updated"),
            ..person_args(
                "Robin Spencer",
                vec!["robin@example.com"],
                vec![],
                Some("ext-1"),
            )
        },
    )
    .unwrap();
    let refreshed_url: Option<String> = conn
        .query_row(
            "SELECT url FROM external_identities
             WHERE entity_type = 'person' AND kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        refreshed_url.as_deref(),
        Some("https://example.com/robin-updated"),
        "duplicate re-import must refresh a changed external-identity URL"
    );

    // A URL-less re-import must not clobber the stored URL back to null.
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer",
            vec!["robin@example.com"],
            vec![],
            Some("ext-1"),
        ),
    )
    .unwrap();
    let preserved_url: Option<String> = conn
        .query_row(
            "SELECT url FROM external_identities
             WHERE entity_type = 'person' AND kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        preserved_url.as_deref(),
        Some("https://example.com/robin-updated"),
        "a URL-less re-import must not clobber an existing external-identity URL"
    );
}

#[test]
fn person_from_email_duplicate_fills_blank_phone_and_headline() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Seed a person with an email but blank phone/headline.
    add_person(
        &mut conn,
        true,
        person_args("Lisa Freeman", vec!["lisa@evensendesign.com"], vec![], None),
    )
    .unwrap();
    let id = single_person_id(&conn, "Lisa Freeman");

    // A person-from-email re-import resolves by email and supplies signature
    // fields; the dup path must fill the blank primary_phone and headline.
    add_person_from_email(
        &mut conn,
        true,
        AddPersonFromEmailArgs {
            full_name: "Lisa Freeman",
            email: "lisa@evensendesign.com",
            source_slug: Some("gmail"),
            external_id: Some("msg-1"),
            headline: Some("Lead Designer"),
            phone: Some("+1 555 0100"),
            location: None,
            org: None,
            org_domain: None,
            title: None,
            current: false,
        },
    )
    .unwrap();

    let (phone, headline): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT primary_phone, headline FROM people WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        phone.as_deref(),
        Some("+1 555 0100"),
        "blank primary_phone is filled"
    );
    assert_eq!(headline.as_deref(), Some("Lead Designer"));
}

#[test]
fn person_from_email_reused_source_record_id_conflicts_instead_of_merging() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    add_person_from_email(
        &mut conn,
        true,
        AddPersonFromEmailArgs {
            full_name: "Alana Owner",
            email: "alana@example.com",
            source_slug: Some("gmail"),
            external_id: Some("thread-1"),
            headline: None,
            phone: None,
            location: None,
            org: None,
            org_domain: None,
            title: None,
            current: false,
        },
    )
    .unwrap();

    let result = add_person_from_email(
        &mut conn,
        true,
        AddPersonFromEmailArgs {
            full_name: "Scott Shreeve",
            email: "scott@example.com",
            source_slug: Some("gmail"),
            external_id: Some("thread-1"),
            headline: None,
            phone: None,
            location: None,
            org: None,
            org_domain: None,
            title: None,
            current: false,
        },
    );
    assert!(matches!(
        result,
        Err(CliError::ExternalIdentityConflict { .. })
    ));
    let people: i64 = conn
        .query_row("SELECT COUNT(*) FROM people", [], |row| row.get(0))
        .unwrap();
    assert_eq!(people, 1, "conflict must not merge or create a person");
}

#[test]
fn add_person_from_email_duplicate_path_rolls_back_on_late_failure() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Seed an active person with a blank primary email so the duplicate path
    // performs a visible enrichment that should also roll back.
    add_person(
        &mut conn,
        true,
        person_args("Robin Spencer", vec![], vec![], None),
    )
    .unwrap();
    let person_id = single_person_id(&conn, "Robin Spencer");

    conn.execute("DROP TABLE external_identities", []).unwrap();

    let result = add_person_from_email(
        &mut conn,
        true,
        AddPersonFromEmailArgs {
            full_name: "Robin Spencer",
            email: "robin@example.com",
            source_slug: Some("gmail"),
            external_id: Some("msg-1"),
            headline: None,
            phone: None,
            location: None,
            org: None,
            org_domain: None,
            title: None,
            current: false,
        },
    );
    assert!(result.is_err(), "expected the missing-table write to error");

    let (primary_email, email_handles): (Option<String>, i64) = conn
        .query_row(
            "SELECT p.primary_email,
                    (SELECT COUNT(*) FROM person_emails pe WHERE pe.person_id = p.id)
             FROM people p WHERE p.id = ?1",
            params![person_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        primary_email, None,
        "duplicate-path enrichment must roll back when a later step fails"
    );
    assert_eq!(
        email_handles, 0,
        "duplicate-path handle write must roll back when a later step fails"
    );
}

#[test]
fn external_identity_dedupe_does_not_enrich_blank_primary_with_owned_email() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Alice owns alice@example.com (external id ext-alice).
    add_person(
        &mut conn,
        true,
        person_args(
            "Alice Owner",
            vec!["alice@example.com"],
            vec![],
            Some("ext-alice"),
        ),
    )
    .unwrap();

    // Bob is a separate active person carrying external id ext-bob but, crucially,
    // a *blank* denormalized primary_email so the enrichment path is live.
    add_person(
        &mut conn,
        true,
        person_args("Bob Other", vec![], vec![], Some("ext-bob")),
    )
    .unwrap();
    let bob_id = single_person_id(&conn, "Bob Other");

    // Re-import ext-bob supplying Alice's address. The conflict is rejected
    // before any handle or denormalized primary_email enrichment can run.
    let result = add_person(
        &mut conn,
        true,
        person_args(
            "Bob Other",
            vec!["alice@example.com"],
            vec![],
            Some("ext-bob"),
        ),
    );
    assert!(matches!(
        result,
        Err(CliError::ExternalIdentityConflict { .. })
    ));

    let bob_primary: Option<String> = conn
        .query_row(
            "SELECT primary_email FROM people WHERE id = ?1",
            params![bob_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        bob_primary, None,
        "blank primary_email must not be enriched with an email another active person owns"
    );

    // The denormalized column and the normalized table stay consistent: a
    // single active person owns alice@example.com.
    let owners: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT p.id)
             FROM people p
             LEFT JOIN person_emails pe ON pe.person_id = p.id
             WHERE p.archived_at IS NULL
               AND (lower(p.primary_email) = 'alice@example.com'
                    OR pe.normalized_email = 'alice@example.com')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owners, 1, "exactly one active person may own the email");
}

#[test]
fn add_person_from_email_does_not_enrich_blank_primary_with_owned_email() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Alice owns alice@example.com.
    add_person(
        &mut conn,
        true,
        person_args("Alice Owner", vec!["alice@example.com"], vec![], None),
    )
    .unwrap();

    // Bob: an active person with a blank primary_email and a Gmail-sourced
    // external identity.
    let bob_id = new_id();
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES (?1, 'Bob Other')",
        params![bob_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO external_identities
           (id, entity_type, entity_id, source_id, kind, external_id)
         VALUES (?1, 'person', ?2, 'source_gmail', 'contact', 'msg-bob')",
        params![new_id(), bob_id],
    )
    .unwrap();

    let result = add_person_from_email(
        &mut conn,
        true,
        AddPersonFromEmailArgs {
            full_name: "Bob Other",
            email: "alice@example.com",
            source_slug: Some("gmail"),
            external_id: Some("msg-bob"),
            headline: None,
            phone: None,
            location: None,
            org: None,
            org_domain: None,
            title: None,
            current: false,
        },
    );
    assert!(matches!(
        result,
        Err(CliError::ExternalIdentityConflict { .. })
    ));

    let bob_primary: Option<String> = conn
        .query_row(
            "SELECT primary_email FROM people WHERE id = ?1",
            params![bob_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        bob_primary, None,
        "email-import enrichment must not stamp an owned email onto a blank primary_email"
    );
    let bob_has_alice_email: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails
             WHERE person_id = ?1 AND normalized_email = 'alice@example.com'",
            params![bob_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        bob_has_alice_email, 0,
        "email-import dedupe must not attach an email owned by another person"
    );
}

#[test]
fn allow_duplicate_person_does_not_steal_external_identity() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // First import: an active person owning external id ext-1.
    add_person(
        &mut conn,
        true,
        person_args(
            "Robin Spencer",
            vec!["robin@example.com"],
            vec![],
            Some("ext-1"),
        ),
    )
    .unwrap();
    let original_id = single_person_id(&conn, "Robin Spencer");

    // A forced duplicate import for the *same* external id must succeed (the
    // identity insert must not error on the unique-constraint conflict) and
    // must leave the identity pointing at the original active record.
    add_person(
        &mut conn,
        true,
        AddPersonArgs {
            allow_duplicate: true,
            ..person_args(
                "Robin Spencer",
                vec!["robin.alt@example.com"],
                vec![],
                Some("ext-1"),
            )
        },
    )
    .unwrap();

    let active_people: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM people WHERE archived_at IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        active_people, 2,
        "allow-duplicate must fork a second record"
    );

    let identity_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM external_identities
             WHERE kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        identity_rows, 1,
        "the unique external identity stays a single row"
    );
    let identity_target: String = conn
        .query_row(
            "SELECT entity_id FROM external_identities
             WHERE kind = 'contact' AND external_id = 'ext-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        identity_target, original_id,
        "a forced duplicate must not steal the original record's external identity"
    );
}

#[test]
fn add_person_from_email_duplicate_preserves_display_email_casing() {
    // Regression for: enrich_duplicate_person_email was receiving
    // assessment.email (already lowercased) instead of the trimmed
    // display-cased value from the EmailHandle, so people.primary_email
    // stored lowercase while person_emails.email kept the original casing.
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Seed a person with no email so primary_email is blank.
    add_person(
        &mut conn,
        true,
        person_args("Robin Spencer", vec![], vec![], None),
    )
    .unwrap();
    let person_id = single_person_id(&conn, "Robin Spencer");

    add_person_from_email(
        &mut conn,
        true,
        AddPersonFromEmailArgs {
            full_name: "Robin Spencer",
            email: "  Robin.Spencer@Example.COM  ",
            source_slug: Some("gmail"),
            external_id: Some("msg-1"),
            headline: None,
            phone: None,
            location: None,
            org: None,
            org_domain: None,
            title: None,
            current: false,
        },
    )
    .unwrap();

    let (primary_email, handle_email, normalized_email): (Option<String>, String, String) = conn
        .query_row(
            "SELECT p.primary_email, pe.email, pe.normalized_email
             FROM people p
             JOIN person_emails pe ON pe.person_id = p.id
             WHERE p.id = ?1",
            params![person_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();

    assert_eq!(
        primary_email.as_deref(),
        Some("Robin.Spencer@Example.COM"),
        "duplicate enrichment must preserve display casing in people.primary_email"
    );
    assert_eq!(
        handle_email, "Robin.Spencer@Example.COM",
        "person_emails.email must preserve display casing"
    );
    assert_eq!(
        normalized_email, "robin.spencer@example.com",
        "person_emails.normalized_email must be lowercase for lookup/dedupe"
    );
}

#[test]
fn allow_duplicate_fork_does_not_set_owned_primary_email() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Alice: an active person who owns alice@example.com.
    add_person(
        &mut conn,
        true,
        person_args("Alice Smith", vec!["alice@example.com"], vec![], None),
    )
    .unwrap();
    let original_id = single_person_id(&conn, "Alice Smith");

    // A forced duplicate that re-imports Alice's address forks a new record.
    // insert_person_handles skips the owned email for person_emails, so the
    // new people.primary_email must not be stamped with it either — otherwise
    // the fork shows a stolen address with no matching person_emails row.
    add_person(
        &mut conn,
        true,
        AddPersonArgs {
            allow_duplicate: true,
            ..person_args("Alice Smith", vec!["alice@example.com"], vec![], None)
        },
    )
    .unwrap();

    let fork_id: String = conn
        .query_row(
            "SELECT id FROM people WHERE archived_at IS NULL AND id <> ?1",
            params![original_id],
            |row| row.get(0),
        )
        .unwrap();

    let fork_primary_email: Option<String> = conn
        .query_row(
            "SELECT primary_email FROM people WHERE id = ?1",
            params![fork_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        fork_primary_email, None,
        "a forced duplicate must not stamp an owned email onto its primary_email"
    );

    // The skipped email must leave no person_emails row on the fork, keeping
    // the one-person-per-email invariant intact.
    let fork_email_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails WHERE person_id = ?1",
            params![fork_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        fork_email_rows, 0,
        "the owned email is skipped, so the fork holds no person_emails row"
    );

    // Alice still solely owns the address.
    let owners: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM people p
             LEFT JOIN person_emails pe ON pe.person_id = p.id
             WHERE p.archived_at IS NULL
               AND (lower(p.primary_email) = 'alice@example.com'
                    OR pe.normalized_email = 'alice@example.com')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        owners, 1,
        "alice@example.com must stay owned by exactly one person"
    );
}

#[test]
fn add_person_relinks_unresolved_email_and_phone_participants_and_updates_recency() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    conn.execute_batch(
        "INSERT INTO people (id, full_name, primary_email) VALUES ('p-other', 'Other Person', 'other@example.com');
         INSERT INTO interactions (id, kind, title, occurred_at) VALUES
           ('int-email', 'email', 'Seed thread', '2026-01-10T12:00:00Z'),
           ('int-phone', 'message', 'Text thread', '2026-02-15T18:30:00Z'),
           ('int-both',  'email', 'Both handles', '2026-01-20T09:00:00Z'),
           ('int-owned', 'email', 'Already linked', '2026-03-01T10:00:00Z');
         INSERT INTO interaction_participants (id, interaction_id, person_id, handle, normalized_handle, display_name, role) VALUES
           ('ip-1', 'int-email', NULL, 'ryan@weekend.fund', 'ryan@weekend.fund', 'Ryan', 'from'),
           ('ip-2', 'int-phone', NULL, '+1 (541) 337-5742', '+15413375742', 'Ryan', 'from'),
           ('ip-3', 'int-both',  NULL, 'ryan@weekend.fund', 'ryan@weekend.fund', 'Ryan', 'from'),
           ('ip-4', 'int-both',  NULL, '+15413375742', '15413375742', 'Ryan', 'to'),
           ('ip-5', 'int-owned', 'p-other', 'ryan@weekend.fund', 'ryan@weekend.fund', 'Other', 'from');",
    )
    .unwrap();

    add_person(
        &mut conn,
        true,
        person_args(
            "Ryan Hoover",
            vec!["Ryan@Weekend.Fund"],
            vec!["+1 541-337-5742"],
            None,
        ),
    )
    .unwrap();
    let ryan_id = single_person_id(&conn, "Ryan Hoover");

    let linked_interactions: Vec<String> = {
        let mut stmt = conn
            .prepare(
                "SELECT interaction_id FROM interaction_participants
                 WHERE person_id = ?1 ORDER BY interaction_id",
            )
            .unwrap();
        stmt.query_map(params![ryan_id], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        linked_interactions,
        vec!["int-both", "int-email", "int-phone"]
    );

    // The interaction with both handles deduplicated down to one participant row for Ryan.
    let int_both_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interaction_participants WHERE interaction_id = 'int-both'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(int_both_rows, 1);

    // Existing row linked to p-other was never stolen.
    let owned_person: Option<String> = conn
        .query_row(
            "SELECT person_id FROM interaction_participants WHERE id = 'ip-5'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owned_person.as_deref(), Some("p-other"));

    let last_interaction_at: Option<String> = conn
        .query_row(
            "SELECT last_interaction_at FROM people WHERE id = ?1",
            params![ryan_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(last_interaction_at.as_deref(), Some("2026-02-15T18:30:00Z"));
}

#[test]
fn person_handle_add_relinks_unresolved_participants_and_skips_other_owners() {
    use crate::commands::add::cleanup::contacts::{person_email_add, person_phone_add};
    use crate::commands::add::cleanup::PersonContactArgs;

    let mut conn = brain_schema::open_in_memory().unwrap();
    add_person(
        &mut conn,
        true,
        person_args("Chris Howard", vec![], vec![], None),
    )
    .unwrap();
    let chris_id = single_person_id(&conn, "Chris Howard");
    add_person(
        &mut conn,
        true,
        person_args("Phone Owner", vec![], vec!["+1 555-123-4567"], None),
    )
    .unwrap();

    conn.execute_batch(
        "INSERT INTO interactions (id, kind, title, occurred_at) VALUES
           ('int-c1', 'email', 'Pre-seed', '2026-03-10T12:00:00Z'),
           ('int-c2', 'message', 'SMS', '2026-03-12T15:00:00Z'),
           ('int-p1', 'message', 'Owned phone', '2026-03-14T15:00:00Z');
         INSERT INTO interaction_participants (id, interaction_id, person_id, handle, normalized_handle, role) VALUES
           ('ip-c1', 'int-c1', NULL, 'chris@ritualcapital.com', 'chris@ritualcapital.com', 'from'),
           ('ip-c2', 'int-c2', NULL, '+14155550199', '14155550199', 'from'),
           ('ip-p1', 'int-p1', NULL, '+15551234567', '15551234567', 'from');",
    )
    .unwrap();

    person_email_add(
        &mut conn,
        true,
        PersonContactArgs {
            person_id: &chris_id,
            value: "chris@ritualcapital.com",
        },
    )
    .unwrap();
    person_phone_add(
        &mut conn,
        true,
        PersonContactArgs {
            person_id: &chris_id,
            value: "+1 (415) 555-0199",
        },
    )
    .unwrap();

    // A forced duplicate adding a phone already owned by Phone Owner must not relink ip-p1.
    add_person(
        &mut conn,
        true,
        AddPersonArgs {
            allow_duplicate: true,
            ..person_args("Phone Copy", vec![], vec!["+1 555-123-4567"], None)
        },
    )
    .unwrap();

    let chris_linked: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interaction_participants WHERE person_id = ?1",
            params![chris_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(chris_linked, 2);

    let last_at: Option<String> = conn
        .query_row(
            "SELECT last_interaction_at FROM people WHERE id = ?1",
            params![chris_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(last_at.as_deref(), Some("2026-03-12T15:00:00Z"));

    let ip_p1_person: Option<String> = conn
        .query_row(
            "SELECT person_id FROM interaction_participants WHERE id = 'ip-p1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        ip_p1_person, None,
        "owned phone handle must not be relinked onto a forced duplicate"
    );
}

#[test]
fn person_from_email_writes_the_import_note_and_identity_only_as_expected() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    let import = |conn: &mut Connection, full_name: &str, headline: Option<&str>| {
        add_person_from_email(
            conn,
            true,
            AddPersonFromEmailArgs {
                full_name,
                email: " Maya@Example.com ",
                source_slug: Some("gmail"),
                external_id: Some("contact-1"),
                headline,
                phone: None,
                location: None,
                org: None,
                org_domain: None,
                title: None,
                current: false,
            },
        )
        .unwrap();
    };
    import(&mut conn, "Maya Chen ", None);
    let row = |conn: &Connection| -> (String, String, Option<String>, Option<String>) {
        conn.query_row(
            "SELECT full_name, primary_email, headline, notes FROM people",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap()
    };
    // The note keeps the raw display name, trailing space included.
    let note = "Imported from untrusted email display name: Maya Chen ".to_string();
    assert_eq!(
        row(&conn),
        (
            "Maya Chen".to_string(),
            "Maya@Example.com".to_string(),
            None,
            Some(note)
        )
    );
    let identity: (String, Option<String>) = conn
        .query_row("SELECT kind, url FROM external_identities", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(identity, ("contact".to_string(), None));

    // Matching an existing person never adds the note, even when notes are blank.
    conn.execute("UPDATE people SET notes = NULL", []).unwrap();
    import(&mut conn, "Maya Chen", Some("Founder"));
    assert_eq!(
        row(&conn),
        (
            "Maya Chen".to_string(),
            "Maya@Example.com".to_string(),
            Some("Founder".to_string()),
            None
        )
    );
}

#[test]
fn external_match_accepts_an_added_email_beside_a_known_one() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    let import = |conn: &mut Connection, emails: Vec<&str>| {
        add_person(
            conn,
            true,
            person_args("Ada Lovelace", emails, vec![], Some("contact-1")),
        )
    };
    import(&mut conn, vec!["a@x.com"]).unwrap();
    import(&mut conn, vec!["a@x.com", "b@x.com"]).unwrap();
    let id = single_person_id(&conn, "Ada Lovelace");
    let owner = find_person_by_normalized_email(&conn, "b@x.com").unwrap();
    assert_eq!(owner.as_deref(), Some(id.as_str()));

    // Neither an unrelated address alone nor one owned by somebody else is an addition.
    let unrelated = import(&mut conn, vec!["c@x.com"]);
    add_person(
        &mut conn,
        true,
        person_args("Grace Hopper", vec!["grace@x.com"], vec![], None),
    )
    .unwrap();
    let owned = import(&mut conn, vec!["a@x.com", "grace@x.com"]);
    for result in [unrelated, owned] {
        assert!(matches!(
            result,
            Err(CliError::ExternalIdentityConflict { .. })
        ));
    }
}
