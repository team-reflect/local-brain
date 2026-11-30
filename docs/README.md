# Local Brain Docs

Working name: **Local Brain**.

Local Brain is a personal CRM built on Reflect Open's local-first desktop
technology:

> An agent-operated local brain with a private desktop UI.

Unlike Reflect Open, this product does not use markdown as the durable source of truth.
SQLite is the durable local store. The main operating path is AI agents writing to and
reading from the brain through a CLI and local skills. The UI exists for quick
browsing, correction, inspection, and showing someone else what the brain knows,
including a graph view centered on the user.

Start with the repository [README](../README.md) for setup and verification,
[Architecture Conventions](plans/architecture-conventions.md) for code ownership,
and [Frontend Architecture](frontend-architecture.md) for the desktop app.
Numbered plans and build logs record the implementation history.

## Docs

- [Product Thesis](product-thesis.md)
- [Reflect Open Technology Base](reflect-open-technology-base.md)
- [Launch Schema](launch-schema.md)
- [Agent Interface](agent-interface.md)
- [Using Codex To Backfill Local Brain](codex-brain-backfill.md)
- [UI Direction](ui-direction.md)
- [Design System](design-system.md)
- [App Icon Generation](app-icon-generation.md)
- [Frontend Architecture](frontend-architecture.md)
- [MVP Plan](mvp-plan.md)
- [macOS Distribution](macos-distribution.md)
- [Implementation Plans](plans/00-overview.md)
- [Technical Decisions — Local Embeddings (llama.cpp + EmbeddingGemma)](decisions/0001-llama-cpp-embeddings.md)
- [Third-Party Notices: EmbeddingGemma](licenses/embeddinggemma.txt) and [llama.cpp](licenses/llama.cpp.txt)
- [Open Questions](open-questions.md)

## Core Bet

People will soon have multiple local agents operating on their behalf. Those agents
need a shared, trusted, inspectable context layer. Local Brain gives them one without
requiring a hosted account, cloud database, or proprietary API.

The product should be useful through agents first. A local agent automation should be
able to update the brain, produce a report, and generate a todo list without requiring
the user to open the UI.
