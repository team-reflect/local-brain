# TDR 0001 — Local embeddings: llama.cpp with EmbeddingGemma

- **Status:** Accepted
- **Date:** 2026-11-30
- **Scope:** Local semantic-search embeddings across `crates/brain-embed`,
  `crates/brain-schema` (`0007_embedding_gemma.sql`), `apps/desktop/src-tauri`,
  `apps/cli`, `packages/core`, and `apps/desktop/src`. Replaces the `fastembed`
  (`all-MiniLM-L6-v2`, 384-dim) and `hf-hub` runtime recorded in
  [docs/reflect-embeddings/](../reflect-embeddings/final-report.md).
- **Decision driver:** Eliminate prebuilt ONNX Runtime dylib downloads, glibc
  coupling, and notarization risk; gain multilingual retrieval with a 2048-token
  window; and align with Reflect Open's embedding runtime.
- **Alternatives evaluated:** keep `fastembed` (ONNX Runtime) and swap only the
  model; `candle`; multilingual MiniLM; EmbeddingGemma 2 (see
  [Why not EmbeddingGemma 2](#why-not-embeddinggemma-2)).

---

## TL;DR

**Local Brain runs local embeddings on `llama.cpp` (`llama-cpp-2`) with
EmbeddingGemma 300M `Q8_0`, truncated via Matryoshka to 256 dimensions.**
`llama.cpp` compiles from source with CMake on every supported target, so there
is no prebuilt ONNX Runtime dylib to download, cache in CI, sign, or match
against Linux glibc. Migration `0007_embedding_gemma.sql` recreates
`chunk_vectors` at `float[256]` and triggers a one-time re-embed of existing
`content_chunks`.

## The decision

### Runtime

- `llama-cpp-2` / `llama-cpp-sys-2` (`0.1.161`, `default-features = false` — no
  OpenMP, no `common` library). Apple Silicon macOS runs on Metal; Linux and
  Windows run on CPU.
- One context, two batch threads (`n_threads_batch = 2`), mean pooling, and the
  model's full `2048`-token context window (`MAX_TOKENS = 2048`). Longer inputs
  are truncated while preserving the closing EOS token.
- `llama.cpp` warnings and errors are forwarded through `tracing`; lower log
  levels are dropped.
- Both `apps/desktop/src-tauri/src/main.rs` and `apps/cli/src/main.rs` set
  `GGML_METAL_NO_RESIDENCY=1` on macOS before any threads start so ggml does
  not abort at process exit while a Metal buffer remains in a residency set.
- `llama-cpp-sys-2` enables ggml CPU kernels only from Rust target features,
  which leaves generic `x86_64` builds on SSE. `.cargo/config.toml` sets
  `GGML_AVX2 = "ON"`, `GGML_FMA = "ON"`, and `GGML_F16C = "ON"` (affecting ggml
  only).
- **Unsupported targets:** Intel macOS (`macos` + `x86_64`) and Android compile
  an explicit unsupported stub, and `brain_embed::supported()` returns `false`
  on those targets as well as `x86_64` CPUs without `avx2`, `fma`, and `f16c`.
  Unsupported devices report `status: "unsupported"`, hide semantic-search
  enable/rebuild controls in Settings, stop polling, and degrade cleanly to
  lexical FTS5 search.

### Model, downloads, and cache

- **Pinned artifact:** `ggml-org/embeddinggemma-300M-GGUF`, `Q8_0`, revision
  `0f741b5a6585bd53aeb15cd1372c56f2a0f65e12`, file
  `embeddinggemma-300M-Q8_0.gguf`, size `333_590_944` bytes (~330 MB), SHA-256
  `b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63`.
- **Model ID and vectors:** `embeddinggemma-300m-q8_0-d256`. Output vectors are
  truncated to 256 dimensions (Matryoshka) and L2-normalized.
- **Asymmetric prompts:** queries are prefixed with
  `task: search result | query: ` and chunks/documents with
  `title: none | text: `.
- **Direct resumable SHA-256 downloader (no `hf-hub`):**
  `crates/brain-embed/src/download.rs` streams directly into `<dest>.part`,
  resumes partial downloads via HTTP `Range: bytes=N-` (handling both `206`
  resumes and `200` restarts), enforces exact byte size, verifies SHA-256
  before atomic rename, deletes `.part` on hash mismatch, and honors
  `HF_ENDPOINT`.
- **Cache resolution & Reflect Desktop reuse:** the cached filename is
  `0f741b5a6585-embeddinggemma-300M-Q8_0.gguf` (`<revision[..12]>-<file>`),
  matching Reflect Open. Resolution order:
  1. `HF_HOME` (if set and non-empty).
  2. Local Brain's own `models/` directory (if already present at `MODEL_SIZE`).
  3. Read-only fallback reuse of Reflect Desktop's
     `~/Library/Application Support/app.reflect.desktop/models` (if complete at
     `MODEL_SIZE`), avoiding a duplicate ~330 MB download when Reflect Desktop
     already fetched the exact GGUF.
  4. Download into Local Brain's `models/` directory.
- **Automatic cleanup:** after loading a model from Local Brain's own `models/`
  directory, `remove_other_models` deletes obsolete files in that directory
  (including the old MiniLM cache and superseded revisions). It never deletes
  files from `HF_HOME` or Reflect Desktop's shared fallback directory.

### Native IPC, locking, and pacing

- Replaces `embed_texts` + `embed_apply` with two prompt-aware native commands:
  - `embed_query(text)` embeds a search query using the query prompt.
  - `embed_chunks(expected_database_path, expected_generation, chunks)`
    deduplicates identical `content_hash` entries within the batch, acquires
    the model mutex *per unique chunk* (using the document prompt) so
    interactive `embed_query` calls can interleave between chunks of a backfill
    batch, and writes all resulting vectors atomically under the guarded active
    database connection. Vectors never cross IPC back to JavaScript.
- Background backfill in `EmbeddingsSync` enables cooperative pacing
  (`pace: true`), resting for the elapsed duration of each embedded batch
  (bounded) while re-checking brain staleness so background indexing does not
  starve the machine. Manual rebuilds run unpaced (`pace: false`).
- Both the desktop app and the `brain` CLI / MCP server share
  `crates/brain-embed` and guard semantic paths with `brain_embed::supported()`.

### Schema and retrieval threshold

- Migration `0007_embedding_gemma.sql` (`LATEST_SCHEMA_VERSION = 7`,
  `EMBEDDING_DIMS = 256`):
  - clears `chunk_embeddings`,
  - runs `DROP TABLE IF EXISTS chunk_vectors` (compatible with Node's
    `@local-brain/db/testing` harness, which strips `vec0` statements), and
  - recreates `chunk_vectors USING vec0(embedding float[256] distance_metric=cosine)`.
  Durable tables — including `content_chunks` — are untouched.
- `MAX_COSINE_DISTANCE = 0.6` (calibrated for 256-dim EmbeddingGemma in both
  `crates/brain-embed` and `packages/core/src/embeddings/semantic.ts`).

### Why not EmbeddingGemma 2

Following Reflect Open's evaluation of
[EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2) (Apache 2.0,
270M text parameters):

- **English retrieval regression:** Google's
  [EmbeddingGemma 2 technical report](https://arxiv.org/html/2610.37364) notes
  a modest regression on English (`MTEB(Eng, v2)` retrieval drops from `55.7`
  to `51.7` at 768 dims, `49.4` at 256 dims). Reflect Open's own 256-dim `Q8_0`
  `llama.cpp` benchmarks confirmed lower nDCG@10 on NFCorpus (`0.367` vs
  `0.349`), ArguAna (`0.667` vs `0.574`), and FiQA2018 (`0.567` vs `0.412`).
- **Latency:** EmbeddingGemma 2 runs 20–45% slower per text on Metal and ~3.6x
  slower on a 2-thread CPU.
- **Runtime support:** `llama-cpp-2` `0.1.161` predates `gemma-embedding2`
  architecture support in `llama.cpp`.

Revisit when a newer EmbeddingGemma improves English retrieval and latency.

### Licensing

- **EmbeddingGemma** is distributed under the Gemma Terms of Use, including the
  Section 3.2 use restrictions and Gemma Prohibited Use Policy. The required
  notice, terms, and policy are committed at
  [docs/licenses/embeddinggemma.txt](../licenses/embeddinggemma.txt).
- **`llama.cpp`** is MIT-licensed; its license text is committed at
  [docs/licenses/llama.cpp.txt](../licenses/llama.cpp.txt).

## Consequences

- On-demand model download size increases from ~90 MB to ~330 MB (0 MB when
  reusing an existing Reflect Desktop cache).
- No ONNX Runtime dependency: CI removes the `~/.cache/ort.pyke.io` cache
  steps, macOS packaging has no external embedding dylib to sign/notarize, and
  Linux builds no longer inherit ONNX Runtime's glibc floor.
- Linux CI jobs (`rust-core` and `rust-desktop`) install `cmake`, `clang`, and
  `libclang-dev` to compile `llama-cpp-sys-2` and run `bindgen`.
- Existing brains automatically re-embed their chunks once at 256 dimensions
  after migrating to schema v7.
- Intel Macs and x86_64 CPUs lacking AVX2/FMA/F16C cleanly fall back to
  lexical FTS5 search.
