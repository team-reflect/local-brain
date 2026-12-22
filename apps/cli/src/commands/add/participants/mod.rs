//! Participant normalization commands for source-led imports. Raw interaction
//! participants are intentionally preserved at ingest time; these commands audit
//! unresolved handles, promote real people deliberately, and repair mistaken
//! handle ownership without provider-specific logic in the CLI.

mod audit;
mod promote;
mod relink;

pub use audit::{audit_participants, ParticipantAuditArgs};
pub use promote::{promote_participant, ParticipantPromoteArgs};
pub(super) use relink::{
    normalize_participant_handle, recompute_relationship_intelligence,
    relink_participants_for_handle, RelinkResult,
};
pub use relink::{repair_participants_relink, ParticipantRelinkArgs};

#[cfg(test)]
mod tests {
    use rusqlite::{params, Connection};

    use super::audit::{recommendation, AuditGroup};
    use super::relink::{
        normalized_repair_handle, recompute_relationship_intelligence, repair_participants_relink,
    };
    use super::{promote_participant, ParticipantPromoteArgs, ParticipantRelinkArgs};
    use crate::commands::add::cleanup::{repair_person_email_move, PersonEmailMoveArgs};
    use crate::commands::add::identity::source_id;
    use crate::commands::add::text::normalize_optional;
    use crate::id::new_id;

    fn add_interaction_with_participants(conn: &Connection, title: &str, participants: &[&str]) {
        let id = new_id();
        conn.execute(
            "INSERT INTO interactions (id, title, occurred_at)
             VALUES (?1, ?2, '2026-06-01T00:00:00.000Z')",
            params![id, title],
        )
        .unwrap();
        for participant in participants {
            let (display_name, handle) = if let (Some(start), Some(end)) =
                (participant.rfind('<'), participant.rfind('>'))
            {
                (
                    normalize_optional(Some(&participant[..start])),
                    normalize_optional(Some(&participant[start + 1..end])),
                )
            } else {
                (None, Some((*participant).to_string()))
            };
            let normalized_handle = handle.as_deref().map(str::to_lowercase);
            conn.execute(
                "INSERT INTO interaction_participants
                   (id, interaction_id, role, handle, normalized_handle, display_name)
                 VALUES (?1,?2,'attendee',?3,?4,?5)",
                params![new_id(), id, handle, normalized_handle, display_name],
            )
            .unwrap();
        }
    }

    #[test]
    fn promote_participant_creates_person_and_relinks_idempotently() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        add_interaction_with_participants(&conn, "Intro", &["Ada Lovelace <ada@example.com>"]);
        add_interaction_with_participants(&conn, "Follow-up", &["Ada Lovelace <ada@example.com>"]);

        promote_participant(
            &mut conn,
            true,
            ParticipantPromoteArgs {
                handle: "ada@example.com",
                full_name: "Ada Lovelace",
                headline: None,
                org: None,
                org_domain: None,
                title: None,
                current: false,
            },
        )
        .unwrap();
        let person_id: String = conn
            .query_row(
                "SELECT id FROM people WHERE primary_email = 'ada@example.com'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let linked: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM interaction_participants WHERE person_id = ?1",
                params![person_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(linked, 2);

        promote_participant(
            &mut conn,
            true,
            ParticipantPromoteArgs {
                handle: "ada@example.com",
                full_name: "Ada Lovelace",
                headline: Some("Mathematician"),
                org: None,
                org_domain: None,
                title: None,
                current: false,
            },
        )
        .unwrap();
        let people: i64 = conn
            .query_row("SELECT COUNT(*) FROM people", [], |row| row.get(0))
            .unwrap();
        assert_eq!(people, 1, "promotion is idempotent by email");
    }

    #[test]
    fn audit_groups_unresolved_handles_and_excludes_linked_people() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        add_interaction_with_participants(
            &conn,
            "Intro",
            &[
                "Ada Lovelace <ada@example.com>",
                "Grace Hopper <grace@example.com>",
            ],
        );
        add_interaction_with_participants(&conn, "Follow-up", &["Ada Lovelace <ada@example.com>"]);
        promote_participant(
            &mut conn,
            true,
            ParticipantPromoteArgs {
                handle: "grace@example.com",
                full_name: "Grace Hopper",
                headline: None,
                org: None,
                org_domain: None,
                title: None,
                current: false,
            },
        )
        .unwrap();

        let source_id = source_id(&conn, None).unwrap();
        assert!(source_id.is_none());
        let mut stmt = conn
            .prepare(
                "SELECT normalized_handle, COUNT(*)
                 FROM interaction_participants
                 WHERE person_id IS NULL
                 GROUP BY normalized_handle",
            )
            .unwrap();
        let unresolved = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(unresolved, vec![("ada@example.com".to_string(), 2)]);
    }

    #[test]
    fn email_move_transfers_handle_and_relinks_when_requested() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let from = new_id();
        let to = new_id();
        conn.execute(
            "INSERT INTO people (id, full_name, primary_email)
             VALUES (?1,'Wrong Owner','wrong@example.com'), (?2,'Right Owner',NULL)",
            params![from, to],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO person_emails
               (id, person_id, email, normalized_email, is_primary)
             VALUES (?1,?2,'wrong@example.com','wrong@example.com',1)",
            params![new_id(), from],
        )
        .unwrap();
        add_interaction_with_participants(&conn, "Repair", &["Wrong <wrong@example.com>"]);
        conn.execute(
            "UPDATE interaction_participants SET person_id = ?1 WHERE normalized_handle = 'wrong@example.com'",
            params![from],
        )
        .unwrap();

        repair_person_email_move(
            &mut conn,
            true,
            PersonEmailMoveArgs {
                email: "wrong@example.com",
                from_person_id: &from,
                to_person_id: &to,
                relink_participants: true,
            },
        )
        .unwrap();
        let owner: String = conn
            .query_row(
                "SELECT person_id FROM person_emails WHERE normalized_email = 'wrong@example.com'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owner, to);
        let linked: String = conn
            .query_row(
                "SELECT person_id FROM interaction_participants WHERE normalized_handle = 'wrong@example.com'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(linked, to);
    }

    #[test]
    fn relink_accepts_opaque_messaging_handles() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let person = new_id();
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES (?1, 'Maya Chen')",
            params![person],
        )
        .unwrap();
        add_interaction_with_participants(
            &conn,
            "WhatsApp DM",
            &[
                "Maya <262594334077110@lid>",
                "Maya WA <61466621201@s.whatsapp.net>",
            ],
        );

        repair_participants_relink(
            &mut conn,
            true,
            ParticipantRelinkArgs {
                handle: "262594334077110@lid",
                person_id: &person,
                from_person_id: None,
                force: false,
            },
        )
        .unwrap();
        let linked: String = conn
            .query_row(
                "SELECT person_id FROM interaction_participants WHERE normalized_handle = '262594334077110@lid'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(linked, person);

        let (_, wa_norm) =
            normalized_repair_handle("61466621201@s.whatsapp.net", "--handle").unwrap();
        assert_eq!(wa_norm, "61466621201@s.whatsapp.net");
        let (_, group_norm) = normalized_repair_handle("120363012345@g.us", "--handle").unwrap();
        assert_eq!(group_norm, "120363012345@g.us");
    }

    #[test]
    fn relink_matches_usernames_without_touching_similar_digits() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES ('p1', 'Alice')",
            [],
        )
        .unwrap();
        add_interaction_with_participants(
            &conn,
            "Chat",
            &["Alice <Alice1>", "Bob <bob1>", "Short code <1>"],
        );
        // How rows were stored before usernames kept their letters.
        conn.execute(
            "UPDATE interaction_participants SET normalized_handle = '1', role = 'from'
             WHERE handle = 'Alice1'",
            [],
        )
        .unwrap();

        repair_participants_relink(
            &mut conn,
            true,
            ParticipantRelinkArgs {
                handle: "alice1",
                person_id: "p1",
                from_person_id: None,
                force: false,
            },
        )
        .unwrap();
        let linked: Vec<(String, String)> = conn
            .prepare(
                "SELECT handle, normalized_handle FROM interaction_participants
                 WHERE person_id = 'p1'",
            )
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(linked, [("Alice1".to_string(), "alice1".to_string())]);
        assert!(normalized_repair_handle("Alice Wyatt", "--handle").is_err());
    }

    #[test]
    fn recompute_relationship_intelligence_ignores_future_events() {
        let conn = brain_schema::open_in_memory().unwrap();
        let person = new_id();
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES (?1, 'Future Proof')",
            params![person],
        )
        .unwrap();
        let past_id = new_id();
        let future_id = new_id();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at)
             VALUES (?1, 'email', 'Past chat', '2026-05-01T10:00:00Z'),
                    (?2, 'event', 'Future conference', '2099-08-15T14:00:00Z')",
            params![past_id, future_id],
        )
        .unwrap();
        for iid in [&past_id, &future_id] {
            conn.execute(
                "INSERT INTO interaction_participants (id, interaction_id, person_id, role)
                 VALUES (?1, ?2, ?3, 'attendee')",
                params![new_id(), iid, person],
            )
            .unwrap();
        }

        let computed = recompute_relationship_intelligence(&conn, &person).unwrap();
        assert_eq!(computed.as_deref(), Some("2026-05-01T10:00:00Z"));
        let stored: Option<String> = conn
            .query_row(
                "SELECT last_interaction_at FROM people WHERE id = ?1",
                params![person],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored.as_deref(), Some("2026-05-01T10:00:00Z"));
    }

    #[test]
    fn recommendation_classifies_opaque_groups_and_bots() {
        let rec = |handle: &str| {
            recommendation(&AuditGroup {
                handle: Some(handle.to_string()),
                ..AuditGroup::default()
            })
        };
        assert_eq!(rec("120363012345@g.us"), "skip");
        assert_eq!(rec("status@broadcast"), "skip");
        assert_eq!(rec("262594334077110@lid"), "review");
        assert_eq!(rec("61466621201@s.whatsapp.net"), "review");
        assert_eq!(rec("dse_na4@docusign.net"), "skip");
        assert_eq!(rec("receipts@stripe.com"), "skip");
        assert_eq!(rec("team@getskimmer.com"), "skip");
        assert_eq!(rec("care@joinascend.com"), "skip");
        assert_eq!(rec("hello@acme.com"), "skip");
        assert_eq!(rec("info@acme.com"), "skip");
        assert_eq!(rec("alerts@bank.com"), "skip");
        assert_eq!(rec("security@bank.com"), "skip");
        assert_eq!(rec("concierge@hotel.com"), "skip");
        assert_eq!(rec("reservations@restaurant.com"), "skip");
        assert_eq!(rec("statements@bank.com"), "skip");
        assert_eq!(rec("billing-invoice@vendor.com"), "skip");
        assert_eq!(rec("do-not-reply@vendor.com"), "skip");
        assert_eq!(rec("newsletter@blog.com"), "skip");
        assert_eq!(rec("news@blog.com"), "skip");
        assert_eq!(rec("updates@service.com"), "skip");
        assert_eq!(rec("orders@shop.com"), "skip");
        assert_eq!(rec("shipping@shop.com"), "skip");
        assert_eq!(rec("maya.chen@example.com"), "promote");
    }
}
