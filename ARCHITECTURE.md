# Architecture

CC History Lite is a read-only pipeline. It turns native on-disk agent history into a canonical
in-memory snapshot, and never persists anything of its own.

This file describes the current working-tree architecture; commit/release status is recorded in
`PLAN.md`. The historical goal-oriented working note
[`docs/design/2026-09-04-goal-oriented-architecture-rethink.md`](docs/design/2026-09-04-goal-oriented-architecture-rethink.md)
re-examines assumptions from observed user workloads. The approved finite query contract is
[`docs/design/2026-09-06-query-contract-v1.md`](docs/design/2026-09-06-query-contract-v1.md);
broader ideas in the earlier notes are not additional approved requirements.

Current delivery status, remaining milestones, and stopping conditions are tracked in
[`PLAN.md`](PLAN.md). Open questions in design notes are not an automatic implementation queue.

## The chain

```
apps/lite-cli ─┐
               ├─→ packages/live-runtime ─→ packages/source-adapters ─┐
apps/lite-tui ─┘             │                                        ├─→ packages/domain
                             └────────────→ packages/canonical ───────┘
```

Dependencies point one way only. Nothing below depends on anything above it, and no package in
the chain depends on a persistent store.

## Runtime flow and failure paths

```mermaid
flowchart LR
  Entry["CLI / Shell / SQL / TUI Request"] --> RootGuard{"assertLiteSourceRoot and Input Validation"}
  RootGuard -->|"Blocked path or invalid query"| FailOut["Structured Error Response (No source write or scan)"]
  RootGuard -->|"Permitted source root"| Plan["Scan Plan and Memory Guard (Metadata, Targeted, Selective Codex, or Full)"]
  Plan -->|"Refused oversized unit"| PartialDiag["Record Loss Diagnostic and Continue Readable Inputs"]
  Plan -->|"Admitted read"| Adapters["Read-Only Source Adapters (SQLite readOnly, parse boundary)"]
  Adapters -->|"Uncertain selective evidence"| Plan
  Adapters -->|"Parsed atoms and diagnostics"| Canonical["Canonical Interpreter and auditProjectionConsistency"]
  PartialDiag --> Canonical
  Canonical --> Snapshot["In-Memory LiveHistorySnapshot and read_status (Zero Store)"]
  Snapshot --> EntryOut["Rendered CLI / JSON / TUI Output"]
```

Invalid queries, missing targets, and forbidden store roots fail before scanning. Selective or
targeted plans fall back conservatively to ordinary reads when native evidence is uncertain or
changes mid-scan, and unreadable or budget-refused inputs record explicit diagnostics in
`read_status` while preserving the readable history.

### Usage and offline prices

```mermaid
flowchart LR
  Native["Native counters and request identities"] --> Parse["Adapter usage fragments"]
  Parse --> Calls["Canonical independent calls and matched compactions"]
  Calls --> Rows["Call timestamp, model and own user turn or null"]
  Rows --> Stats["Project / model / source / time statistics"]
  Catalog["Bundled prices, official Fast supplements and local overrides"] --> Names["Canonical exact / alias / bounded longest-name match"]
  Rows --> Names
  Names -->|"Matching version and rate variant"| Price["Per-call context rate"]
  Names -->|"Unknown or ambiguous price"| Unpriced["Retained tokens and unpriced model"]
  Unpriced --> Stats
  Price --> Stats
  Parse -->|"Unsupported or malformed evidence"| Diagnostics["Retained evidence and read diagnostics"]
```

`codex-usage.ts` and `codex-request-matching.ts` own Codex call identity, standalone
`token_usage_record` pairing/revision reconciliation, compaction recovery, and fork-prefix
exclusion. A normal counter that already includes a compaction covers that request once; a
matched remote compaction or genuinely unmatched `token_usage_record` adds its own request
usage. Calls without a real user submission retain `turn_id: null` and contribute to session
and aggregate totals. `usage.ts` buckets independent calls by their recorded timestamp;
user-turn counts deduplicate actual turn identities across rows.

`model-name-matching.ts` owns generic model-name resolution, separator spellings, alias chains,
numeric-version boundaries and independent rate qualifiers such as Fast/Flex. Zero-tariff
subscription-plan catalog entries (`-plan`) are excluded before candidate matching so dated
variants fall back to paid base models rather than `$0` plan stubs. Authored spelling
wins before separator fallback; equal-length conflicting prices remain unpriced. Opaque routing
aliases and explicit price overrides remain configurable. Each synchronous aggregation reuses one
resolution per raw model; later calibration reads the current config without a persistent cache.
`usage-pricing.ts` selects whole-request context rates using the individual call's total input,
including cache, before aggregation, splits 5-minute vs 1-hour cache writes (`cache_write_1h`),
and tracks per-call cache savings and `>200K` high-context tier call counts. For models covered
by the catalog or `--pricing` overrides (with component token breakdowns), catalog/override
pricing and component multipliers govern; native adapter `reported_cost_usd` acts as a fallback
for unpriced or total-only/cost-only rows, while external flat billing digest `entries[]` keep
`reported_cost_usd` authoritative with unit-price-weighted 5-part cost splits. Turn-only
evidence retains base-rate estimates. `usage-time.ts` buckets local
hours (`hour`), days, weeks, and months and selects hourly granularity automatically for `today`,
`24h`, and custom ranges up to 48 hours. `usage-diagnostics.ts` derives cache hit rates, 5-part
cost shares, dual-marker quota pace projections, 24-hour activity profiles, and enriched
`by_session` rollups with subagent and tool counts. The manual refresh script owns upstream
downloads; CLI/TUI execution uses bundled prices and explicit local configuration. Source paths,
comparison evidence and remaining format coverage are recorded in
[the ccusage accounting comparison](docs/research/2026-11-17-ccusage-accounting.md) and
[the Magpie usage comparison](docs/research/2026-12-04-magpie-usage.md).

### `@cchistory/domain`

Canonical type definitions and projections — `SessionProjection`, `UserTurnProjection`,
`ProjectIdentity`, source status, usage shapes. Pure types and pure functions; performs no I/O
and has no dependencies. `ParsedSessionEvidence` and `SessionInterpretation` define the borrowed
evidence boundary; shared masking and token-value operations retain one implementation here.
`LogicalQuery` and `CanonicalQueryResult` define the finite collection-query boundary.

### `@cchistory/canonical`

Storage-neutral semantics shared by every reader:

- session interpretation, submission boundaries, token-to-reply association, and complete contexts
  (`session-interpreter.ts`)
- project linking and fallback project observations (`project-linker.ts`, `fallback-projects.ts`)
- read ordering (`read-order.ts`)
- collection row projection, predicates, ordering, pagination and common templates (`query.ts`)
- search matching and ranking (`search.ts`)
- related-work projection (`related-work.ts`)
- usage aggregation, offline pricing, multi-host digest deduplication, calendar
  micro-treemap bucketing, prompt-free annual/audit report synthesis, and diagnostics
  (`usage.ts`, `usage-pricing.ts`, `usage-time.ts`, `usage-diagnostics.ts`,
  `usage-breakdown.ts`, `usage-precision.ts`, `usage-digest.ts`, `usage-digest-merge.ts`,
  `usage-digest-window.ts`,
  `usage-calendar.ts`, `usage-calendar-treemap.ts`, `report.ts`, `report-sanitize.ts`)
- AI agent/MCP/extension activity correlation (`agent-inventory.ts`) with native
  per-tool pre-launch startup context merging (`startup_contexts`) and pure
  zero-I/O cross-host project reconciliation (`project-merge.ts`) plus shared
  read-only v1 envelope builders (`domain: "ai_agents" | "projects"`, `delta: null`)
- upstream source format-drift diagnostics (`source-format-drift.ts`) that inspect
  projected source counts, non-info `unknown_fragment` loss ratios, and zero-token
  streaks on native-usage platforms without mutating source evidence or `read_status`

This layer decides *what history means*. It must never learn where history is stored.

### `@cchistory/source-adapters`

The 23 adapters (10 `stable`, backed by `mock_data/stable-adapter-validation.json`
real-world validation manifests and `registry.test.ts`, and 13 `experimental`),
plus the probe pipeline that drives them (`core/blob-capture.ts`, `core/record-extraction.ts`,
`core/parser*.ts`, and `core/probe*.ts`). Each adapter knows one tool's on-disk layout
and normalizes it into parsed session metadata, atoms, edges, and provenance. Runtime explicitly
supplies the canonical interpreter when calling `runSourceProbe`; the collector invokes it after
native reconciliation and assembles its results with source diagnostics into a probe payload.
There is no adapter-owned projection implementation or default interpreter, and neither sibling
package imports the other. It never materializes a snapshot or imports the runtime.

Grok Bot inventories both SQLite stores and JSONL without opening a database during
discovery. The normal budgeted parse establishes store preference within one attempt;
a store with conversation atoms suppresses its duplicate JSONL before capture. An
empty, unreadable or non-conversation-only store allows JSONL, while unexpected store
records and parse losses remain in the payload. There is no process-wide store-content
cache, so the next read observes SQLite WAL changes through its read-only transaction.

The collector still hydrates native draft metadata, performs source-specific cross-file
reconciliation, and decodes question schemas. The interpretation boundary
(`session-interpreter.ts` + `turn-context-builder.ts`) supports three context build modes:
`"full"` constructs complete `TurnContextProjection` nodes; `"evidence_only"`
(`contextMode: "none"` with `retainConversationEvidence: true`) retains masked assistant replies
for conversation evidence without system messages or tool-call projections; and `"summary_only"`
(`contextMode: "none"` without conversation evidence) skips `TurnContextProjection` allocation
and assistant text masking altogether while sharing the exact token-usage attribution rules.
Linking, ordering, tool usage summaries, and session-family accounting remain canonical work.

For windowed CLI `stats`, `report`, and `ls --since` reads (`--since` / `--start` / `--from` without `--project` or
`--session`), runtime passes `activityAfterMs` to `time-window-plan.ts` and
`source-adapters/src/core/time-window-pruning.ts`. A connected session family (including
fork parents, delegated children, and companion files) is pruned only when BOTH OS `mtime` and an
independent upper bound (64 KiB trailing JSONL timestamps for plain-text `.jsonl`, or native Codex
`state_*.sqlite` `threads.updated_at` via `codex/state-index.ts` for packed `.jsonl.zst`, failing
open if any state database is unreadable or outside the Codex home) precede `activityAfterMs - 36 h`;
pruned files stay registered in `selectionEvidence` so mid-scan mutations fall back automatically
to an unpruned read, and `read_status` reports `unverified` (`observed_diagnostics`) whenever files
were pruned. For Antigravity stores carrying a native `conversation_summaries.db`,
`antigravity/summary-index.ts` performs a single read-only pre-index pass (exposing workspace URIs,
bidirectional `parent_conversation_id` family closure, `max(summary, db, wal)` timestamps, and
lightweight metadata probing for unindexed `.db` files) so `scan-planner.ts` narrows targeted
session reads, `--dir` scopes, and `--since` windows before ScanGuard memory estimation without
creating any persistent store; stores lacking `conversation_summaries.db` or its
`parent_conversation_id` column fall back to ordinary file discovery, while legacy files
(`state.vscdb`, `entries.json`, `Conversation_*_History.md`) remain included and unfiltered
alongside narrowed SQLite sessions. Antigravity SQLite (`antigravity/sqlite.ts`) selectively reads
`step_payload` inside SQLite only for conversation replies (`14`/`15`/`82`), subagent `101`
delegated instructions, non-zero `step_format`, and unknown future step types (omitting multi-MB
tool `132` and non-subagent lifecycle payloads with lazy fallback when metadata lacks a tool call
or fails to decode), decodes `steps.status` (`3`/`5` done, `6`/`7` canceled/error + `error_details`)
into paired `tool_result` records, and projects subagent `step_type = 101` `agent_message` steps
into `delegated_instruction` evidence without synthesizing `UserTurn`s. See
[2026-12-05 M2 scan speed benchmarks](docs/research/2026-12-05-m2-scan-speed.md).

Sources are scanned one at a time so each raw payload is released before the next begins.
Adapters declaring `logicalSessionGrouping: "source_session_id"` (Codex, Claude Code) are
projected one logical session at a time.

Lite requests metadata-only raw-record retention. The collector releases raw JSON
after parsing/native reconciliation, retaining identity, provenance and
`raw_size_bytes` with explicit `raw_text_retained: false`; the public probe default
continues to retain raw bodies. ZCode and AMP lend already-decoded objects to the parser rather
than encoding and decoding them again; private decoded references stop at the parse boundary.
Metadata-only byte accounting uses native JSON skeleton serialization and bounded large-string
escape counting, retaining the exact normalized UTF-8 size without a whole large JSON encoding.
AMP shares its decoded root with native session identity extraction. Canonical contribution accounting consumes the
recorded byte lengths. A metadata-only previous payload cannot support native
raw-text incremental reconciliation and therefore receives a fresh read.

Large Codex/Claude/Factory JSONL (and compressed Codex `.jsonl.zst` rollouts decoded via
native Zstandard with a 256 MiB cumulative cap and live `SourceReadBudget` admission; older
Node 22 runtimes without native Zstandard record a `codex_zstd_unsupported` warning diagnostic)
uses bounded block reads and linear line assembly,
parsing records as they arrive rather than collecting complete raw bodies first. Checksum capture
and parsing remain separate passes because record identity depends on the complete checksum.
Delimiter lookup uses buffer searches, capture reuses its block, and bounded tail copies avoid
retaining full block backing buffers.
Admission checks growing physical records during checksum capture and parsing.
Small admitted files (up to 8 MiB) retain the cheaper buffered path. ZCode keeps
one read-only SQLite transaction, a compact part-locator inventory, message rows
per session and part-body reads admitted by value length before retrieval. Inventory admission
uses a conservative locator/message-ID byte aggregate without sorting or evaluating body lengths;
the ordered inventory then computes each body length once. This is still a metadata prepass and
inventory traversal. It does not retain a whole-source message/part body result array. Whole-file formats
still allocate whole files, priced against live headroom; the 64 MiB fallback cap
applies when no allocation budget is installed, and explicit whole-file caps remain
binding. File size is not a replacement for allocation admission.

Multi-home tools (Codex, Kimi, Antigravity, Pi, Oh My Pi) expose one `SourceDefinition` per
slot and supply additional homes through `getSupplementalSourceRoots` when scanning default
roots (explicit `--source-root` overrides isolate to the requested path). Pi child transcript
references are resolved at the probe boundary before entering `canonical`, which reconciles
recursive subagent usage without filesystem access.

Codex also supplies bounded-line native activity evidence for one selective query plan: session
identity, timestamp upper bounds and tool names. These are facts for runtime planning, not an
adapter-owned interpretation of latest or delegated eligibility.

For read-only configuration inventory and opt-in Git metadata, `inventory/` (`toml.ts`,
`redaction.ts`, `agent-config-reader.ts`) parses local agent configs and extension names while
stripping basic auth, query tokens, command secrets, and env/header values at the parse boundary,
and `core/git-project.ts` (`inspectLocalProjectGitMetadata`) runs bounded, offline-only local
Git commands (`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`) without mutating repositories.

### `@cchistory/live-runtime`

Materializes a probe payload into a `LiveHistorySnapshot` — the in-memory equivalent of a
queryable store. It applies the canonical layer's linking, ordering, search, and usage logic
and exposes the read API the surfaces consume (`listProjects`, `listResolvedSessions`,
`listResolvedTurns`, `getTurnContext`, `search`, `getUsageOverview`, …).

The finite SQL frontend parses in an isolated worker and positively validates into `LogicalQuery`.
`scanLiteQuery` chooses complete reads or the single proven Codex latest read policy; both use
the same probe, canonical interpreter and query executor. Selective execution checks every admitted
file's activity bound, then can skip older groups before full payload interpretation. It does not
avoid inventory I/O and never exposes a partial materialization as a reusable full snapshot.
Uncertain or changed selection evidence falls back to an ordinary read.

Additional runtime policies include:

- **Memory admission** (`system-memory.ts`, `scan-guard.ts`): launchers may grow the default
  heap to half available memory, preserving explicit Node settings; library calls keep
  the caller's heap. macOS estimates available memory
  from free + inactive pages; Linux combines MemAvailable with known cgroup headroom.
  Preflight estimates warn and proceed using the active sequential unit (`×3`, or `×1.5` for
  path-backed SQLite container units) plus compacted steady-state retained bytes (`×0.15` by
  default, `×0.5` when retaining conversation evidence) for light scans, or total bytes (`×8`)
  for full scans, reporting steady-state overhead and the source owning the peak unit. Per-input admission
  considers the smaller of that estimate and remaining V8 heap; oversized inputs leave diagnostics
  while other history remains readable. The watchdog reserves 25% of the initial system estimate,
  capped at 512 MiB. Unavailable macOS telemetry stays unknown; heap admission still applies.
  All empirical multipliers, diagnostic thresholds, cache bounds, and upstream spec constants are
  indexed in [`docs/contracts/empirical-constants.md`](docs/contracts/empirical-constants.md).
- **Source-root guarding and unreadable-source isolation** (`assertLiteSourceRoot`, `path-utils.ts`, `scan-orchestration.ts`): refuses any path containing a `.cchistory`
  segment, any `cchistory.sqlite`, any path overlapping `~/.cchistory`, and any Full bundle root
  (a directory holding both `manifest.json` and `payloads`). Explicit source roots, `--digest`
  inputs, and `--export-digest` outputs fail fast; auto-discovered supplemental roots that fail
  the guard are skipped individually with a `supplemental_root_skipped` warning audit so one bad
  config path never aborts the rest of the scan. During default multi-source discovery, a single
  `EPERM`/`EACCES` source root is recorded as `sync_status: "error"` with a `source_permission_denied`
  audit (`read_status.status: "partial"`) while sibling readable sources continue; if every
  explicitly requested `--source`/`--source-root` is unreadable, the scan fails loudly.
- **Multi-root deduplication and digest I/O** (`usage-digest-io.ts`, `live-runtime/src/index.ts`):
  repeatable `--source-root <slot>=<path>` overrides scan rotated archive directories in one
  pass and deduplicate overlapping native sessions before snapshot materialization. Optional
  `--digest <file|dir>` reads prompt-free `cchistory-lite-usage-digest/v1` summaries (JSON or
  gzip, bounded at 256 MiB uncompressed) into an in-memory `MergedUsageDataset` without creating
  or consulting any local store. Canonical assigns compact per-session turn keys and
  same-timestamp event ranks before date/model filtering. Identified copies union by
  session origin and event position; legacy copies retain the guarded preference rule.
  External day entries keep a civil date, not a synthetic observation hour.

```mermaid
flowchart LR
  Local["Unfiltered local usage"] --> Identity["Session origin + time + occurrence"]
  Imports["v1 digest inputs"] --> Merge["Reconcile copies and retain contributing hosts"]
  Identity --> Merge
  Merge --> Scope["Apply requested filters"]
  Scope --> Export["v1 digest: optional window_origin"]
  Scope --> Metrics["Observed calls + aggregate amounts"]
  Metrics --> Reports["Calendar, stats and report"]
```

### `@cchistory/lite-cli` and `@cchistory/lite-tui`

Two thin surfaces over the same runtime. The CLI is one-shot: read, render, exit. The TUI owns
one current snapshot. Shell uses runtime's `LiveHistoryReader`: one collection snapshot plus
up to four detail snapshots under a 16 MiB retained-data estimate. Known detail targets use
exact session reads. Conversation search retains masked user/reply evidence separately from
tool/system contexts; a later bounded `read` can reuse it directly. Successful refresh replaces
the collection and clears details; failed refresh preserves both. Each response exposes the
actual snapshot's read identity, so collection and detail reads are not presented as one native
transaction. The shell closes
on exit/EOF or configurable idle expiry (300 seconds by default). CLI/shell latest/list selections,
v2 operations and SQL use shared canonical templates/execution; compatibility is input/output
adaptation, with the replaced selection branches removed. Neither surface contains history
semantics of its own — anything they compute would be a bug in
layering. CLI `search` defaults to conversation search (`--content conversation`, grouping hits by
top-level session or `--group-by message`; `--prompts-only` restricts matching to titles and user
prompts). The TUI search pane defaults to prompt/title matching and switches to full conversation
search on demand with `Ctrl+F`. Terminal visualization (`stats-visuals.ts` in both surfaces),
single-source CLI help (`help.ts` derived from `agent-contract.ts`), the standalone offline HTML
report (`apps/lite-cli/src/report/`, tokens/layout documented in [`docs/design/DESIGN.md`](docs/design/DESIGN.md)),
and TUI clipboard copy (`clipboard.ts`, OSC 52 + platform fallback) render or forward canonical
snapshot data without computing usage or search semantics.

Canonical `conversation-evidence.ts` ranks complete search candidates before surface pagination.
`evidence-anchor.ts` binds an excerpt to the session, role, timestamp and masked text independently
of potentially changing positional IDs. An anchor is checked only within the requested, scoped
target. A continuation cursor still binds the whole ordered target to its revision.
Canonical `conversation-evidence.ts` owns evidence ordering, content-bound cursors, bounded
Unicode text pages and conversation search with delegated hits grouped under their parent.
Messages retain the child session and turn IDs. Visible assistant messages and subagent
`delegated_instruction` records without a canonical user turn retain a message ID and explicit
null turn ID; no turn is invented. Turn-less sessions also retain `unbound_tool_calls` when full
context is requested (`show session --full`), and default `--json` responses omit bulk
`diagnostics.sources` and `diagnostics.loss_audits` while preserving `read_status`,
`projection_issues`, `diagnostics.format_drift`, and non-zero `diagnostics.directory_scope`
(SQL `query-result/v3` keeps its `diagnostics` wrapper with a stratified representative sample of
at most 20 `loss_audits` plus `loss_audits_truncated` / `loss_audits_total`; `--diagnostics`
restores full uncapped diagnostics and emits structured stderr JSONL). `read-status.ts` summarizes observed losses,
unknown directory attribution, projection issues and intentionally limited reads. SQL coverage
still describes execution on a snapshot; it does not certify native-source completeness.
These are additive agent operations; the legacy authored search and detail output remain.
Message-grouped conversation search is opt-in (`group_by: "message"`); the default
session grouping stays compatible. Prepared evidence readers hash immutable content
once in bounded chunks; snapshot-owned reader/rank caches use entry and retained-unit
LRU limits. These do not bound full semantic state. Optional runtime diagnostics
flow through the CLI's reviewed `--diagnostics` stderr JSONL entry; the surfaces
do not infer progress, ranking or completeness independently.

## Context discipline

Reading full assistant/tool context for every turn is the expensive path, so it is opt-in:

| Caller | Context mode |
| --- | --- |
| `sources`, `ls`, `latest`, `tree`, `search --prompts-only`, SQL `query`, `show project`, `show source`, `stats`, `report`, `inventory`, `shell` startup, TUI startup | `none` — tool/system display formatting skipped, context dropped after deriving turns (lightweight `tool_usage_summary` retained per session for activity correlation) |
| CLI `search` (default conversation), markdown `export`, TUI `Ctrl+F` conversation search, `query`/`shell` `content: "conversation"` | `none` with `retainConversationEvidence: true` — masked user and assistant text retained without heavy tool/system contexts |
| `show session <complete-canonical-id>` | targeted `full` scan of that one logical session |
| `show session <fuzzy-ref>`, `show turn <ref>` | one `matching` scan; context retained only for possible resolver matches |
| JSON/JSONL `export` | `full` |
| TUI `turn <ref>` | targeted `full` rescan of that one logical session |

Every adapter declares whether session targeting happens by file, within a
multi-session container, or as a hybrid. File-capable adapters narrow the file
set before parsing; container adapters filter native rows/seeds before canonical
projection. Target misses are errors and never fall back to a full result.

Directory scope remains canonical semantics, but the runtime may use adapter
metadata as a conservative scan plan. Codex and Claude Code inspect session ids,
cwd fields, and their canonical ordering keys in a bounded worker pool before
projection. A resolved non-matching logical session is skipped; missing,
malformed, cross-file conflicting, or otherwise uncertain cwd evidence always
falls back to the full read-only probe.

## Enforced boundaries

The layering above is checked mechanically, not trusted:

- **`architecture-rules.json`** + `scripts/verify-architecture-boundaries.mjs` — scans production
  sources (tests excluded) for forbidden imports per rule. A rule matching zero files fails as a
  *vacuous rule*, so rules cannot silently rot into no-ops.
- **`scripts/verify-lite-boundaries.mjs`** — walks the production dependency graph from
  `live-runtime`, `lite-cli`, and `lite-tui`, and rejects any dependency on a persistent store or
  server application, at both the manifest and the import level.

Both run in CI. `pnpm run verify:governance` runs the first; `pnpm test` runs the second.

## Zero-store guarantees

| Guarantee | Where it is enforced |
| --- | --- |
| No store is created or read | `assertLiteSourceRoot`, plus tests asserting `~/.cchistory` never appears |
| `--store` / `--db` are impossible | Rejected at argument-parse time in both binaries |
| Sources are never written | SQLite sources opened `readOnly: true`; adapters have no write path |
| Export cannot masquerade as a backup | Schema `cchistory-lite-export/v1`, no import command, destination validated against source roots and store paths |
| No mutation commands exist | `sync`, `import`, `backup`, `restore`, `merge`, `gc`, `migration` are explicitly blocked; `agent` only prints contracts/docs |

## Fixtures

`mock_data/` holds sanitized transcripts for every adapter, and is the sole input to the test
suite. Tests must never depend on real user history, and real history must never be committed.
