//! Clap CLI definitions, argument conversions, and top-level command dispatch.

pub mod args;
mod convert;

pub use args::Cli;

use crate::commands::{
    add, contract, embed as embed_cmd, graph as graph_cmd, maintenance, mcp, read, report,
    resolve_text, source, status,
};
use crate::db;
use crate::error::CliError;
use args::*;

pub fn run(cli: Cli) -> Result<(), CliError> {
    let storage = if matches!(cli.command, Command::Mcp) {
        db::resolve_storage_with_manifest_fallback(cli.brain.as_deref(), cli.db.as_deref())?
    } else {
        db::resolve_storage(cli.brain.as_deref(), cli.db.as_deref())?
    };
    let db_path = storage.database_path.clone();
    let json = cli.json;

    match cli.command {
        Command::Path => status::path(&storage, json),
        Command::Status => status::status(&storage, json),
        Command::Doctor => status::doctor(&storage, json),
        Command::Contract => contract::contract(&storage, json),

        Command::Add { what } => {
            let mut conn = db::open(&db_path)?;
            match *what {
                AddCommand::Person(a) => add::add_person(&mut conn, json, a.to_command()),
                AddCommand::PersonFromEmail(a) => {
                    add::add_person_from_email(&mut conn, json, a.to_command())
                }
                AddCommand::Relationship(a) => {
                    add::add_relationship(&mut conn, json, a.to_command())
                }
                AddCommand::Asset(a) => add::add_asset(
                    &mut conn,
                    storage.assets_path.as_deref(),
                    json,
                    a.to_command()?,
                ),
                AddCommand::Document(a) => add::add_document(&mut conn, json, a.to_command()?),
                AddCommand::Interaction(a) => {
                    add::add_interaction(&mut conn, json, a.to_command()?)
                }
                AddCommand::Organization(a) => {
                    add::add_organization(&mut conn, json, a.to_command())
                }
                AddCommand::Project(a) => add::add_project(&mut conn, json, a.to_command()?),
                AddCommand::Task(a) => add::add_task(&mut conn, json, a.to_command()?),
                AddCommand::AiNote(a) => add::add_ai_note(&mut conn, json, a.to_command()?),
                AddCommand::Fact(a) => add::add_fact(&mut conn, json, a.to_command()?),
            }
        }
        Command::Import { what } => match *what {
            ImportCommand::Interaction(a) => {
                let mut conn = db::open(&db_path)?;
                add::add_interaction(&mut conn, json, a.to_command()?)
            }
            ImportCommand::Document(a) => {
                let mut conn = db::open(&db_path)?;
                add::add_document(&mut conn, json, a.to_command()?)
            }
            ImportCommand::Transcript(a) => {
                let mut conn = db::open(&db_path)?;
                add::add_transcript(&mut conn, json, a.to_command()?)
            }
            ImportCommand::Audit(a) => {
                let conn = db::open_existing(&db_path)?;
                add::import_audit(&conn, json, a.to_command())
            }
            ImportCommand::Participants { what } => match what {
                ImportParticipantsCommand::Audit(a) => {
                    let conn = db::open_existing(&db_path)?;
                    add::audit_participants(&conn, json, a.to_command())
                }
                ImportParticipantsCommand::Promote(a) => {
                    let mut conn = db::open(&db_path)?;
                    add::promote_participant(&mut conn, json, a.to_command())
                }
            },
            ImportCommand::Finalize(a) => {
                let conn = db::open(&db_path)?;
                add::import_finalize(&conn, json, a.to_command())
            }
        },
        Command::Repair { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                RepairCommand::PersonEmail { what } => match what {
                    RepairPersonEmailCommand::Move(a) => {
                        add::repair_person_email_move(&mut conn, json, a.to_command())
                    }
                },
                RepairCommand::PersonPhone { what } => match what {
                    RepairPersonPhoneCommand::Move(a) => {
                        add::repair_person_phone_move(&mut conn, json, a.to_command())
                    }
                },
                RepairCommand::Participants { what } => match what {
                    RepairParticipantsCommand::Relink(a) => {
                        add::repair_participants_relink(&mut conn, json, a.to_command())
                    }
                },
                RepairCommand::Chunks { what } => match what {
                    RepairChunksCommand::DedupeExact(a) => {
                        add::repair_exact_chunks(&mut conn, json, a.to_command())
                    }
                },
            }
        }
        Command::Merge { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                MergeCommand::Person(a) => add::merge_person(&mut conn, json, a.to_command()),
            }
        }
        Command::Archive { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                ArchiveCommand::Person(a) => {
                    add::archive_record(&mut conn, json, a.to_command(add::ArchiveKind::Person))
                }
                ArchiveCommand::Organization(a) => add::archive_record(
                    &mut conn,
                    json,
                    a.to_command(add::ArchiveKind::Organization),
                ),
                ArchiveCommand::Interaction(a) => add::archive_record(
                    &mut conn,
                    json,
                    a.to_command(add::ArchiveKind::Interaction),
                ),
                ArchiveCommand::Document(a) => {
                    add::archive_record(&mut conn, json, a.to_command(add::ArchiveKind::Document))
                }
            }
        }
        Command::Unlink(a) => {
            let mut conn = db::open(&db_path)?;
            add::unlink_records(&mut conn, json, a.to_command())
        }
        Command::Person { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                PersonCommand::Rename(a) => add::rename_person(&mut conn, json, a.to_command()),
                PersonCommand::Email { what } => match what {
                    PersonEmailCommand::Add(a) => {
                        add::person_email_add(&mut conn, json, a.to_command())
                    }
                    PersonEmailCommand::Remove(a) => {
                        add::person_email_remove(&mut conn, json, a.to_command())
                    }
                },
                PersonCommand::Phone { what } => match what {
                    PersonPhoneCommand::Add(a) => {
                        add::person_phone_add(&mut conn, json, a.to_command())
                    }
                    PersonPhoneCommand::Remove(a) => {
                        add::person_phone_remove(&mut conn, json, a.to_command())
                    }
                },
            }
        }
        Command::Enrich { what } => {
            let mut conn = db::open(&db_path)?;
            match *what {
                EnrichCommand::Person(a) => add::enrich_person(&mut conn, json, a.to_command()),
                EnrichCommand::Organization(a) => {
                    add::enrich_organization(&mut conn, json, a.to_command())
                }
            }
        }
        Command::Asset { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                AssetCommand::Text { what } => match what {
                    AssetTextCommand::Set(a) => add::set_asset_text(
                        &mut conn,
                        json,
                        &a.asset_id,
                        &resolve_text(a.text.as_deref(), a.text_file.as_deref())?,
                        &a.source,
                    ),
                },
            }
        }
        Command::Remember(a) => {
            let mut conn = db::open(&db_path)?;
            add::remember(&mut conn, json, a.to_command()?)
        }
        Command::Promote { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                PromoteCommand::Fact(a) => add::promote_fact(&mut conn, json, a.to_command()),
            }
        }
        Command::Tag { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                TagCommand::Ensure(a) => add::ensure_tag(&mut conn, json, a.to_command()),
                TagCommand::Attach(a) => add::attach_tag(&mut conn, json, a.to_command()),
            }
        }
        Command::SelfPerson { what } => match what {
            SelfCommand::Show => {
                let conn = db::open_existing(&db_path)?;
                add::show_self(&conn, json)
            }
            SelfCommand::Set(a) => {
                let mut conn = db::open(&db_path)?;
                add::set_self(&mut conn, json, a.to_command())
            }
        },
        Command::Affiliate(a) => {
            let mut conn = db::open(&db_path)?;
            add::affiliate(&mut conn, json, a.to_command())
        }
        Command::Suggest { what } => match what {
            SuggestCommand::Project(a) => {
                let mut conn = db::open(&db_path)?;
                add::suggest(&mut conn, json, a.to_command()?)
            }
            SuggestCommand::Organization(a) => {
                let mut conn = db::open(&db_path)?;
                add::suggest(&mut conn, json, a.to_command()?)
            }
            SuggestCommand::List(a) => {
                let conn = db::open_existing(&db_path)?;
                add::list_suggestions(&conn, json, &a.status)
            }
            SuggestCommand::Accept { id } => {
                let mut conn = db::open(&db_path)?;
                add::accept_suggestion(&mut conn, json, &id)
            }
            SuggestCommand::Dismiss { id } => {
                let mut conn = db::open(&db_path)?;
                add::dismiss_suggestion(&mut conn, json, &id)
            }
        },
        Command::Source { what } => {
            let mut conn = db::open(&db_path)?;
            match what {
                SourceCommand::Ensure(a) => source::ensure(&mut conn, json, a.to_command()),
            }
        }

        Command::Search(a) => {
            let conn = db::open_existing(&db_path)?;
            read::search(&conn, json, &a.query, a.limit)
        }
        Command::Embed(a) => {
            if a.status {
                let conn = db::open_existing(&db_path)?;
                embed_cmd::status(&conn, json)
            } else {
                let mut conn = db::open_existing(&db_path)?;
                embed_cmd::run(&mut conn, json, a.to_command())
            }
        }
        Command::Retrieve(a) => {
            let conn = db::open_existing(&db_path)?;
            read::retrieve(&conn, json, a.to_command())
        }
        Command::GetRecords(a) => {
            let conn = db::open_existing(&db_path)?;
            read::get_records(&conn, json, a.to_command())
        }
        Command::Show { kind, id } => {
            let conn = db::open_existing(&db_path)?;
            read::show(&conn, json, &kind, &id)
        }

        Command::Today => {
            let conn = db::open_existing(&db_path)?;
            report::today_brief(&conn, json)
        }
        Command::Calendar(a) => {
            let conn = db::open_existing(&db_path)?;
            if a.list_calendars || matches!(a.action, Some(CalendarCommand::Calendars)) {
                report::calendar_list_calendars(&conn, json)
            } else {
                report::calendar(&conn, json, a.to_command()?)
            }
        }
        Command::Brief { what } => match what {
            BriefCommand::Get(a) => {
                let conn = db::open_existing(&db_path)?;
                add::brief_get(&conn, json, a.date.as_deref())
            }
            BriefCommand::Set(a) => {
                let mut conn = db::open(&db_path)?;
                let content = resolve_text(a.text.as_deref(), a.text_file.as_deref())?;
                add::brief_set(
                    &mut conn,
                    json,
                    add::SetBriefArgs {
                        date: a.date.as_deref(),
                        title: a.title.as_deref(),
                        content,
                        model: a.model.as_deref(),
                    },
                )
            }
        },
        Command::Maintenance { what } => match what {
            MaintenanceCommand::Health => {
                let conn = db::open_existing(&db_path)?;
                maintenance::health(&conn, Some(&db_path), json)
            }
            MaintenanceCommand::DedupeNotes(a) => {
                let mut conn = db::open_existing(&db_path)?;
                maintenance::dedupe_notes(
                    &mut conn,
                    json,
                    maintenance::DedupeNotesArgs {
                        dry_run: a.dry_run,
                        all_matching_titles: a.all_matching_titles,
                    },
                )
            }
            MaintenanceCommand::StaleTasks(a) => {
                let mut conn = db::open_existing(&db_path)?;
                maintenance::stale_tasks(
                    &mut conn,
                    json,
                    maintenance::StaleTasksArgs {
                        older_than_days: a.older_than_days,
                        include_with_due: a.include_with_due,
                        project: a.project.as_deref(),
                        archive: a.archive,
                        reason: a.reason.as_deref(),
                        dry_run: a.dry_run,
                    },
                )
            }
            MaintenanceCommand::CleanQuotes(a) => {
                let mut conn = db::open_existing(&db_path)?;
                maintenance::clean_quotes(&mut conn, json, a.dry_run)
            }
            MaintenanceCommand::IndexTasks(a) => {
                let mut conn = db::open_existing(&db_path)?;
                maintenance::index_tasks(&mut conn, json, a.dry_run)
            }
            MaintenanceCommand::RefreshRecency(a) => {
                let mut conn = db::open_existing(&db_path)?;
                maintenance::refresh_recency(&mut conn, json, a.dry_run)
            }
            MaintenanceCommand::Vacuum => {
                let mut conn = db::open_existing(&db_path)?;
                maintenance::vacuum(&mut conn, &db_path, json)
            }
        },
        Command::Mcp => {
            let mut conn = db::open(&db_path)?;
            mcp::serve(&mut conn, &db_path)
        }
        Command::Report { what } => {
            let conn = db::open_existing(&db_path)?;
            match what {
                ReportCommand::Daily => report::report_daily(&conn, json),
            }
        }
        Command::Tasks { what } => match what {
            TasksCommand::PlanDay { limit } => {
                let conn = db::open_existing(&db_path)?;
                report::plan_day(&conn, json, limit)
            }
            TasksCommand::Update(a) => {
                let mut conn = db::open(&db_path)?;
                add::update_task(&mut conn, json, a.to_command()?)
            }
            TasksCommand::Complete(a) => {
                let mut conn = db::open(&db_path)?;
                add::complete_task(&mut conn, json, a.to_command()?)
            }
        },
        Command::Changes(a) => {
            let conn = db::open_existing(&db_path)?;
            report::changes(&conn, json, &a.since, a.limit)
        }
        Command::ImportContext(a) => {
            // A priming command: tolerate a brand-new brain (create + migrate like
            // `status`) so "run this first" works before any data exists.
            let conn = db::open(&db_path)?;
            report::import_context(&conn, json, a.limit)
        }
        Command::Graph(a) => {
            if a.center != "self" {
                return Err(CliError::Runtime(format!(
                    "unsupported --center '{}' (only 'self')",
                    a.center
                )));
            }
            let conn = db::open_existing(&db_path)?;
            graph_cmd::graph(&conn, json)
        }
        Command::Intro(a) => {
            let conn = db::open_existing(&db_path)?;
            read::intro(&conn, json, a.to_command())
        }
    }
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::*;

    #[test]
    fn calendar_cli_parses_source_and_calendars_subcommand() {
        let parsed = Cli::try_parse_from([
            "brain",
            "--json",
            "calendar",
            "--after",
            "2026-12-01",
            "--before",
            "2026-12-15",
            "--source",
            "db",
        ])
        .unwrap();
        let Command::Calendar(args) = parsed.command else {
            panic!("expected Calendar command");
        };
        assert!(args.action.is_none());
        assert!(!args.list_calendars);
        assert_eq!(args.source, "db");
        assert_eq!(
            args.to_command().unwrap().source,
            report::CalendarSource::Db
        );

        let sub = Cli::try_parse_from(["brain", "--json", "calendar", "calendars"]).unwrap();
        let Command::Calendar(args) = sub.command else {
            panic!("expected Calendar command");
        };
        assert!(matches!(args.action, Some(CalendarCommand::Calendars)));

        let flag =
            Cli::try_parse_from(["brain", "--json", "calendar", "--list-calendars"]).unwrap();
        let Command::Calendar(args) = flag.command else {
            panic!("expected Calendar command");
        };
        assert!(args.list_calendars);
    }
}
