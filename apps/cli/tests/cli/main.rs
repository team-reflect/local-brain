//! Integration tests for the `brain` CLI against a temporary SQLite database.
//! They run the real built binary (`CARGO_BIN_EXE_brain`), assert the stable
//! JSON contracts, and verify stdout/stderr separation.

mod assets_docs;
mod cleanup_repair;
mod common;
mod contract;
mod hygiene;
mod import_enrichment;
mod interactions;
mod people_orgs;
mod read_graph;
mod tasks_memory_today;
