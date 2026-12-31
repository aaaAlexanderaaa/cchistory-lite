# Changelog

All notable changes to CC History Lite are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.3] - 2026-12-31

### Added

- Added `README_CN.md` (cross-linked from `README.md`) and expanded npm discovery `keywords` in `scripts/build-lite-artifact.mjs`.
- Added per-file `metadataOnly` reuse and `ProbeOptions.retained_contributor_origin_paths` in `@cchistory/source-adapters` for shared-core parity with full `cchistory`.

### Fixed

- Accelerated interactive TUI `stats` filtering, time-window cycling, sorting, and view switching (eliminating multi-second freezes on large histories):
  - Memoized default-catalog lookups in `createModelNameMatcher` (`model-name-matching.ts`, bypassing when custom `aliases`/`catalog_overrides` are present), shared one `PricingResolverSession` and single-pass `evaluateRowCost` (`usage-row-pricing.ts`) across breakdown rollups, matrices, diagnostics, calendars, and `estimateMissExtraCostUsd`, and eliminated repeated thread sorting, double row filtering, `O(M×N)` model-resolution scans, and `O(families×loops)` lookups.
  - Added a single-slot active fallback (`lastUsageBaseRows`) alongside `usageBaseRowsCache` so snapshots with >50,000 usage events no longer drop to 0% base-row cache hit rate, wired cached base rows into overview/rollup/matrix helpers, and memoized non-rolling week bucketing in `extractUnfilteredUsageRows` and `mergeUsageSourcesToRows`.
  - Extracted `LiteUsageQueryEngine` and made `reduceLiteStatsState` resolve view data lazily. Rendering and selection share the snapshot time. Matrix views reuse each sort order, and single-dimension rollups price rows as they go unless session diagnostics also need the costs.
  - Rolling weeks use the exact query time for both local and merged data. Matrix grouping keeps distinct dimension values separate even when a digest contains NUL characters.
- Restored full canonical text search recall past 16 KiB (`materializeSearchCandidate`) while bounding per-text highlight collection (`MAX_HIGHLIGHTS_PER_TEXT = 64`) and hit-count score bonus (`MAX_SCORE_HIGHLIGHT_HITS = 20`) so long prompts stay searchable without inflating JSON payloads or drowning title relevance.

## [0.10.2] - 2026-12-26

### Added

- Read-only Antigravity `conversation_summaries.db` pre-indexing (`packages/source-adapters/src/platforms/antigravity/summary-index.ts`) with bidirectional `parent_conversation_id` family closure, multi-store identity handling, unindexed `.db` lightweight header probing, and `max(summary, db, wal)` time-window pruning to accelerate `--dir`, `--since`, and targeted session scans without creating any store.
- Delegated subagent observability on `show session` (`--full`, `--json`, and Markdown export) without fabricating `UserTurn`s: added `ConversationEvidenceRole = "delegated_instruction"`, Antigravity SQLite `step_type = 101` (`agent_message`) extraction, and `unbound_tool_calls` for turn-less sessions (`turn_count: 0`, `turn_id: null`).
- High-frequency CLI ergonomics: `ls --since <window>` (for `projects`, `sessions`, `families`), `show` compatibility with `--dir` / `--no-dir`, and `export --dir <path>` / `--session <ref>` (with targeted exact-ID fast path).
- Stratified representative `loss_audits` capping (`<=20`, prioritizing `error > warning > info` across `(source_id, diagnostic_code, loss_kind)`) with optional `loss_audits_truncated` and `loss_audits_total` in `cchistory-lite-query-result/v3`.
- Double-verified time-window pruning for packed Codex `.jsonl.zst` rollouts (`packages/source-adapters/src/platforms/codex/state-index.ts`) using read-only `state_*.sqlite` `threads.updated_at` paired with OS `mtime` (failing open whenever any state DB is unreadable or outside the Codex home).

### Changed

- Default `--json` outputs (`cchistory-lite/v2`, `cchistory-lite-canonical/v1`, `cchistory-lite-query-result/v2`) now omit bulk `diagnostics.sources` and `diagnostics.loss_audits` while preserving `read`, `read_status`, `projection_issues`, `diagnostics.format_drift`, and non-zero `diagnostics.directory_scope`; pass `--diagnostics` to include full uncapped diagnostics.
- `--limit-files <n>` now selects the newest `n` files by descending `max(mtime, wal.mtime)` and deprioritizes Antigravity `conversation_summaries.db` below session files.
- Renamed `stats --json` usage diagnostics payload field from `diagnostics` to `usage_diagnostics` so it never collides with scan diagnostics, and capped default `usage_diagnostics` (and nested `breakdown.diagnostics`) arrays to top-5 previews with `*_total` counters and `truncated: true` (`--diagnostics` / `--json=canonical` expand `usage_diagnostics` in full; `--anomalies` and `--by family|tool` emit full top-level arrays).
- Suppressed plain-text `Scan guard warning` lines on `stderr` in `--json` mode unless `--diagnostics` is passed (which emits structured `cchistory-lite-diagnostic/v1` JSONL).
- Antigravity SQLite seed extraction (`antigravity/sqlite.ts`) now skips fetching multi-MB `step_payload` blobs inside SQLite for `step_type = 132` tool calls and non-subagent empty-system lifecycle steps (with lazy fallback when metadata lacks a tool call or fails to decode) and stops base64-encoding discarded lifecycle payloads into `rawJson`.

### Fixed

- Mapped `SessionReferenceNotFoundError` in CLI error handling to `code: "reference_not_found"` and exit code `2` (parity across exact-ID `--dir` mismatches on Codex and Antigravity).
- Handled late-2026 Codex `response_item` subtypes (`additional_tools`, `configuration_update`, `compaction` preserving `context_compacted` boundaries without copying `encrypted_content`), `input_image` content items (without copying base64 data URIs), and `event_msg:raw_response_completed` lifecycle notifications without false-positive loss audits or token double-counting.

- Removed three exact-probe bottlenecks on Antigravity stores (`!options.readBudget` guard in `scan-executor.ts`, single-session `.db`/transcript misclassified as multi-session containers in `probe-targets.ts`, and blanket Antigravity skip exemptions + unnecessary live language-server probing when disk SQLite resolves all targets).
- Fixed `show session <id> --full --json` dropping `assistant_replies`; default non-`--full` JSON now emits `assistant_replies_omitted: true` instead of a misleading `assistant_replies: []`.
- Decoded Antigravity SQLite `steps.status` (`3`/`5` done, `6`/`7` canceled/error) and `error_details` protobuf into paired `tool_result` records so Antigravity tool calls report real `success` / `error` status instead of staying `[pending]`.
- Fixed cross-platform mixed batch `query --request` failing when `sessionRefs` spanned multiple platforms by scoping `target_session_refs` per platform and validating missing targets after cross-source merge (`SessionReferenceNotFoundError`).
- Eliminated Antigravity false-positive `antigravity_unhandled_record` warnings from `step_type = 17` (`CHECKPOINT`) and empty `sqlite:trajectory_meta` / `sqlite:conversation_summaries[...]` metadata records, and downgraded non-loss `unanchored_generation` / `missing_step_timestamp` diagnostics to `info`.
- Isolated single-source `EPERM` / `EACCES` permission errors during default multi-source discovery (`sync_status: "error"`, `source_permission_denied`, `read_status: "partial"`) while still failing loudly when every explicitly selected `--source` / `--source-root` is unreadable.
- Handled `EPIPE` on `stdout` / `stderr` so piping CLI output to `head` or similar tools exits cleanly with code `0`.

## [0.10.1] - 2026-12-15

### Added

- Search anchors for bounded reads near matched text, including a later occurrence in a long reply.
  Trace can omit the turn table with `--no-turns` or `include_turns: false`.

### Fixed

- Page all matching sessions and open the matched child message, including assistant-only sessions.
  Keep imported usage across TUI search changes, honor `--no-local`, and release the
  terminal input stream on quit.
- Reconcile native digest windows using pre-filter identities and retain host labels on re-export.
  Keep activity independent of pricing, weight monthly cache hits by input, and distinguish
  dated invoices from observed calls, sessions and hours.
- Antigravity and large source trees: replaced recursive spread `walkFiles` and large-array
  `.push(...items)` merges with iterative traversal and loop appends to prevent V8 call-stack
  overflows (`RangeError`), and pruned non-source Antigravity runtime/cache directories
  (`brain/*/.system_generated/steps`, `worktrees`, `Partitions`, and Electron caches) during
  file discovery.

## [0.10.0] - 2026-12-05

### Added

- Self-contained offline single-file HTML annual & audit report command `cchistory-lite report [output.html]` (M4, [`docs/design/DESIGN.md`](docs/design/DESIGN.md)):
  - Defaults to a 365-day (`year`) Chinese (`--lang zh`) annual briefing with an English edition via `--lang en` (override window with `--since`, `--start`/`--end`, or `--all-time`) and reuses `stats` filtering, pricing rules/multipliers, quota tracking, and multi-host `--digest` / `--no-local` merging with zero persistent store and zero external CDNs.
  - Renders a Direction B (`1A Sand`) warm editorial layout with chapter-aligned right-margin sidenotes (collapsing inline beneath paragraphs on half-screen and mobile viewports), interactive 53-week SVG calendar micro-treemap (`source | model | project | host | role`), monthly & 24-hour rhythm charts, 5-part cost mix & cache distribution, cost-ranked breakdown tables with Focus+Context cross-highlighting and URL hash sync, ranked diagnostics, and optional `--with-inventory` agent/MCP/startup-context audit.
  - Enforces a prompt-free, title-free, path-free, secret-free canonical boundary (`packages/canonical/src/report.ts`, `report-sanitize.ts`), adds `--anonymize` (`Project A/B/…`, `Host 1/2/…`), ships `schemas/cchistory-lite-report-v1.schema.json` for `--json`, and rejects unsafe export destinations (`~/.cchistory`, `cchistory.sqlite`, symlinks, native source roots).
- Experimental read-only `cline` and `roo_code` adapters (M3, lifting supported sources to 23)
  via a shared `packages/source-adapters/src/platforms/cline-family/` reader:
  - Discovers VS Code / fork `globalStorage` roots (`Code`, `Code - Insiders`, `Cursor`,
    `Windsurf`, `VSCodium`, Linux `.vscode-server`), Cline CLI (`$CLINE_DATA_DIR`, `$CLINE_DIR/data`,
    `~/.cline/data`), and Roo Code CLI (`~/.vscode-mock/global-storage` when `tasks/` exists)
    while walking only `tasks/` (never `checkpoints/`) and deduplicating overlapping multi-root
    task copies.
  - Pairs `ui_messages.json` (with read-only `claude_messages.json` and `api_conversation_history.json`
    fallbacks) against `task_metadata.json`, `state/taskHistory.json`, `history_item.json`, and
    `<environment_details>` multi-root workspace and per-call model context.
  - Reconciles Cline exclusive `tokensIn` (with `providerId === "openai"` cached-input double-count
    protection, legacy `api_req_finished` pairing, `deleted_api_reqs`, and `subagent_usage`) and
    Roo Code post-`v3.29.5` cache-inclusive `tokensIn`, `condense_context` spend, and Boomerang
    `parentTaskId` delegated child sessions.
- Zero-store scan speedups (M2):
  - Added `contextBuildMode` (`"full" | "evidence_only" | "summary_only"`) in
    `packages/canonical/src/turn-context-builder.ts` so `contextMode: "none"` skips full
    `TurnContextProjection` allocation, assistant masking, and tool-call projections while
    preserving exact 21-adapter canonical parity.
  - Added double-verified conservative time-window archive pruning (`activityAfterMs`) for
    plain-text JSONL session families in `time-window-pruning.ts` and `time-window-plan.ts`,
    wired into windowed CLI `stats --since/--start/--from` with fork/subagent family retention,
    version-guarded live-mutation fallback, `time_window_prune` diagnostics, and honest
    `read_status` (`unverified` / `observed_diagnostics`) reporting.
- Canonical upstream source format-drift warnings (`source_blobs_without_sessions`,
  `high_unrecognized_record_ratio`, and `usage_capable_source_zero_tokens`) in
  `packages/canonical/src/source-format-drift.ts`, exposed on
  `LiveHistorySnapshot.formatDriftWarnings`, CLI stderr warnings, `sources --complete`,
  `show source`, and JSON `diagnostics.format_drift`.

### Changed

- Rewrote `README.md` around three core user journeys (multi-agent browsing/resume, token/cache
  auditing & offline HTML annual reporting, and local config inventory / agent-native JSON+SQL),
  added sanitized TUI and bilingual HTML preview screenshots under `docs/assets/`, and refreshed
  the comparison matrix (`Omnilogue`, `cass`, `ccusage`) (M5).
- Calibrated light-scan memory estimates (active unit `×3`, path-backed SQLite container `×1.5`,
  default steady-state retained bytes `×0.15`, conversation-evidence retained bytes `×0.5`), split
  steady-state vs peak-unit warnings in `ScanRiskAssessment`, and promoted `factory_droid`, `amp`,
  `gemini`, `cursor_agent`, and `grok` to `logical_session` projection boundaries with single-file
  uncertainty isolation and one transient read-plan retry (`d683e64`).
- Accelerated hot-path text/regex scanning across `codex/runtime.ts`, `canonical/src/tool-call-summary.ts`,
  and `domain/src/masks.ts` (ASCII pre-check on exit-code extraction, O(1) error-prefix/first-line
  scans, and precompiled per-context mask templates), delivering 5.4×–6.7× faster heavy scans and
  11.7× faster windowed archive `stats` scans on fixed corpora.
- Tightened public schema and contract parity: added `$id` headers to
  `cchistory-lite-query-v3.schema.json` and `cchistory-lite-query-result-v3.schema.json`,
  and enforced 1:1 parity across `schemas/`, `agent-contract.ts`, and `verify-lite-artifact.mjs`.
- Modularized the four largest production hubs (`apps/lite-cli/src/index.ts`,
  `packages/live-runtime/src/index.ts`, `packages/source-adapters/src/core/probe.ts`, and
  `packages/source-adapters/src/core/parser.ts`) into cohesive ≤500-line modules while
  preserving all public exports and runtime behavior.
- Reconciled native token counting, multi-home discovery, and pricing semantics across all 21
  adapters against Magpie `v0.1.5535`:
  - Pricing precedence keeps bundled catalog, `--pricing` overrides, context tiers, 1-hour
    cache-write rates (`cache_write_1h`), and component multipliers authoritative for known
    models; native `reported_cost_usd` serves as a fallback for unpriced or cost-only/total-only
    rows, while external billing digest `entries[]` remain authoritative with unit-price-weighted
    5-part cost splits.
  - Zero-tariff `-plan` catalog entries are excluded before prefix matching so dated model
    variants resolve to paid base entries (for example `qwen3-max-2026-01-23` → `qwen3-max`).
  - Unified Codex (`CODEX_HOME`, `~/.codex`, hidden `~/.codex*` profiles, archives) and Kimi
    (CLI + Kimi Work Daimon homes) to single-slot `SourceDefinition`s with supplemental root
    discovery matching Antigravity, Pi, and Oh My Pi; invalid supplemental roots skip with a
    `supplemental_root_skipped` warning audit rather than aborting the scan.

### Fixed

- Codex: paired standalone/revised `token_usage_record` calls with `token_count` checkpoints
  (including across `compacted` boundaries and out-of-order revisions), excluded inherited fork
  checkpoints across fork families, added `.jsonl.zst` streaming decompression with a 256 MiB /
  `SourceReadBudget` decoded cap and graceful Node <22.15 diagnostics, and preserved `turn_id`
  on model-less `turn_context` records.
- Antigravity, Kimi, Grok, ZCode, CodeBuddy, Hermes, Pi / Oh My Pi, OpenCode, OpenClaw,
  Factory Droid, Accio, Amp, and Claude Code: fixed cross-platform Cindy/Kimi-Work profile
  discovery, Anthropic vs OpenAI inclusive prompt token handling in CodeBuddy, ZCode v2
  `forkOrigin` deduplication and multi-`step-finish` accumulation, Grok fallback double-counting,
  Hermes IEEE-754 cost-dust ghost records, Pi recursive multi-level subagent reconciliation and
  path-boundary isolation, Claude Code 1h cache-write deduplication, and model inheritance across
  independent usage records.
- Runtime multi-root scanning: fixed `beginScanGuard` collisions on repeatable `--source-root`
  arguments and cleaned up losing `candidates`, `related_work`, and `blobs` during overlapping
  session deduplication.
- Reports, digest merging, export guards, and time-window pruning (`3fa520d`):
  - Extracted full-range period, monthly trend (with dense-axis label thinning), and highlight
    resolution into `packages/canonical/src/report-period.ts` and added optional
    `calendar_start_date` / `calendar_end_date` fields to `cchistory-lite-report/v1` so 366-day
    calendar clamping stays scoped to the heatmap without distorting multi-year totals or narratives.
  - Shared `resolveReportDefaultSince` with scan time-window resolution so `--end`/`--to`-only
    reports retain pre-year history.
  - Resolved default native source roots and honored `--source-root` / `--home` overrides in
    `assertSafeExportDestination`, including `--no-local` digest exports without a local snapshot.
  - Stripped inline absolute paths and replaced raw host, origin, label, and file path strings
    across `sanitizeDigestMerge` source and aggregate warnings.
  - Added `mergeReadStatuses` and `MergedUsageDataset.getReadStatus` to propagate merged
    `read_status` across reports and re-exported digests, and preserved explicit `session_id`,
    `turn_id`, `agent_name`, `source`, and `cache_creation_1h_input_tokens` on authoritative flat
    billing `entries[]`.
  - Unioned `relatedSessionRefs` alongside `forkParentKey` during time-window file-family pruning
    via shared `sessionRefMatchesGroup`.

### Removed

- Removed unreferenced legacy `schemas/cchistory-lite-query-v1.schema.json` and
  `schemas/cchistory-lite-query-result-v1.schema.json` (runtime already rejects
  `cchistory-lite-query/v1`).

## [0.9.5] - 2026-12-03

### Added

- Unified `Tab` `More Actions` bottom drawer and unambiguous `0:Overview`
  navigation across all TUI `stats` views (`0:Overview`, `Calendar`, `Matrix`,
  `Sessions`, `Anomalies`, `Trace`, and `Calibrate`): bottom status bars show
  only frequent core controls (`0/Esc overview` + `Tab more`), `Tab` opens the
  bottom drawer with view switching pinned at the top and context-specific
  secondary options with live values below the brick wall/charts without
  obscuring them (`↑/↓ + Enter` or direct `[key]` trigger; lowercase `q` is
  blocked while the drawer is open; `p` switches `Rules`/`Models` panes in
  Calibrate; `onData` guards key/render errors against abrupt TUI exit).
- Multi-host and rotated-backup usage digests (`cchistory-lite-usage-digest/v1`)
  and centered calendar heatmap view in CLI `stats` and TUI (`C:Calendar`):
  - Generic `--start` / `--end` time bounds (keeping `--from` / `--to` as
    equivalent aliases) and `--since` presets (`90d`, `180d`, `365d`, `year`,
    `YYYY`, `YYYY-MM`).
  - Prompt-free `stats --export-digest <file|->` (raw JSON or `.json.gz`,
    `--host-id`, `--origin`, `--with-git`, `--home`), repeatable
    `--source-root <slot>=<path>` scanning across rotated backup directories
    with automatic overlapping-session deduplication, and in-memory merging via
    `--digest <file|dir>` / `--no-local` (plus optional day-level external
    billing `entries[]` with authoritative `reported_cost_usd`).
  - `--host <id>`, `--role <role>`, `--by host`, and `--by role` filters and
    rollups across CLI and TUI `stats`.
  - Centered GitHub-style Mon–Sun calendar heatmap (`stats --calendar`, TUI
    `C:Calendar`), capped at 1 year per wall, never wrapping, with 1/8th-block
    horizontal proportional day bricks (`▏▎▍▌▋▊▉█` with `fg`/`bg` dual color
    channels and SGR background spaces on solid cells: `3×1` 24-step / ~4.2%
    resolution, `2×1` 16-step square, or `1×1` 7-row compact via `z` /
    `--calendar-mode`), restrained 3-color OKLCH equal-luminance dark and light
    palettes (Top 1 steel blue, Top 2 switchable `sage` green / `rose` / `teal`
    via `p` or `--calendar-palette`, neutral white/silver `other`, cross-color
    `ΔL* <= 0.4` on dark/stipple, `D` / `--calendar-theme dark|light`), 3-way
    display mode (`u` / `--calendar-fill stipple|scaled|full`: transparent-bg
    `░▒▓█` stipple density by default, low-glare dark 1/8th solid bricks
    `L* 13→52`, or flat calm chroma), category color dimensions (`source`,
    `model`, `project`, `host`, `role`, `mix`, `intensity`), horizontal panning
    (`←/→/↑/↓`, `H`/`L`, `PgUp`/`PgDn`), period stepping (`[`/`]`), Top 2
    category toggles (`1`–`2`), shared stats filter pinning (`Space`/`W`/`N`),
    and a clean 2-column annual summary footer.

### Changed

- Retired the built-in `builtin:antigravity-agent-4x` quota rule after
  Antigravity fixed its default 4× subagent multiplier (scoped `--multiplier
  antigravity:subagent,custom_agent=<factor>` overrides remain supported).

## [0.9.4] - 2026-12-01

### Added
- Antigravity `agy` CLI (`~/.gemini/antigravity-cli`) and Antigravity IDE
  (`~/.gemini/antigravity-ide`) store discovery alongside the existing desktop
  app root (`~/.gemini/antigravity`), reusing the read-only SQLite/protobuf
  decoder without changing existing app projections.
- Gemini CLI `.jsonl` session log replay (`$set`, `$rewindTo`, `$patch` with
  `updates`, `removeIds`, and `orderIds`), nested subagent session attribution
  and targeted full-ID/prefix reads, exact `.json` → `.jsonl` migration
  precedence, `checkpoint-*` exclusion, `GEMINI_CLI_HOME` home override, and
  native per-message token usage translation.

### Fixed

- Deduplicate Antigravity conversation SQLite databases when the same
  `cascade_id` appears across multiple sibling stores (`antigravity`,
  `antigravity-cli`, `antigravity-ide`), preferring the copy with newer
  conversation activity and recording an `info` diagnostic instead of
  double-counting turns and tokens.
- Respect injected `pathExists` in Antigravity supplemental root discovery,
  strip trailing slashes in `deriveOfficialAntigravityHome`, and keep explicit
  `--source-root` overrides on a specific native `~/.gemini/antigravity*` store
  isolated from sibling stores.
- Include Gemini `tokens.tool` (`toolUsePromptTokenCount`) in non-cached input
  tokens so canonical usage never double-counts `thoughts` when `tool ===
  thoughts`, clamp malformed `cached > input` counts to `0` with a
  `gemini_invalid_token_usage` warning, ignore empty text `Part` objects
  (`{ text: "" }`), propagate patched `toolCalls[].status`, trim
  `GEMINI_CLI_HOME`, and construct Gemini session seeds directly so system-only
  sessions (`info`/`warning`/`error`) and `$patch.orderIds` record ordering are
  preserved.

## [0.9.3] - 2026-11-30

### Added

- Rule-based usage pricing multipliers (`cchistory-lite-pricing/v2`) and built-in
  platform/model quota rules: unified ordered `rules` matching `source`, `role`
  (`main` / `subagent` / `custom_agent`), `model` (with wildcard patterns), and
  `agent`, supporting overall `multiply`, optional per-component `parts`, and
  `mode: "multiply" | "override"` while remaining backward-compatible with
  `cchistory-lite-pricing/v1`. Ships with three built-in rules enabled by
  default — Antigravity `subagent` and `custom_agent` `4×` quota multiplier
  (`builtin:antigravity-agent-4x`), Codex `gpt-6.1-sol` `cache_read` `1.5×`
  (`builtin:codex-gpt-6.1-sol-cache-read`), and Codex `gpt-6-astra` /
  `gpt-6.2-*` `cache_read` `2×` (`builtin:codex-gpt-6-cache-read`) — visible in
  stats, individually overridable or disableable by rule ID, and globally
  toggleable via `--no-builtin-rules`, `"use_builtin_rules": false`, or TUI `B`.
  CLI `--multiplier` accepts scoped expressions (`antigravity:subagent=4`,
  `codex:gpt-6.2-*=2`, `builtin:antigravity-agent-4x=2`), and `--export-pricing`
  / TUI `E` exports compact `v2` JSON with only modified and custom rules.
- Antigravity execution-role attribution: extracts `execution_role`
  (`subagent` / `custom_agent`) and `agent_name` from native SQLite
  `trajectory_metadata_blob` (`parent_conversation_id`, `nesting_depth`,
  `subagent_spec`, `agent_script`, `static_config`) and `conversation_summaries`,
  preserving role classification even when a parent session is out of scope.
- Canonical per-component adjusted-usage totals (`rule_adjusted_cost_usd` and
  `rule_adjusted_tokens` on `UsageCostBreakdown`) and per-model rule match
  details (`matched_rule_details` with call counts and list-cost shares),
  unified across `stats`, rollups, matrix, diagnostics, `trace`, and SQL `calls`.
- Centralized empirical constants catalog (`docs/contracts/empirical-constants.md`)
  and script/tokenizer-aware startup token estimation for ASCII and CJK files.

### Changed

- CLI `stats --explain-pricing` and TUI `m:Calibrate` redesigned into a two-pane
  `Rules` + `Models` view: `Tab` switches panes, `Rules` supports live
  toggling/stepping/adding/disabling (`Space`, `+/-`, `e`, `a`/`n`, `d`, `B`),
  and `Models` displays editable `Base×`, blended `Avg×`, and matched-rule
  list-cost share percentages by default while collapsing the five token-part
  columns (`In×`/`CR×`/`CW×`/`Out×`/`R×`) behind `x`.
- TUI stats 2×2 dashboard quadrants rearranged into reading order (`1: By source`
  | `2: By project` over `3: By day` | `4: By model`) with aligned
  `←`/`→`/`Tab`/`1–4` navigation (`source → project → day → model → source`),
  toggleable two-color stacked `Bar(Adj$)` / `Bar(Tok)` bars (`M` manual toggle
  plus automatic sync when cycling `o` sort through `tokens` / `adjusted_cost` /
  `list_cost`, separating `1×` base and rule-adjusted segments), and persistent
  `o` sort visibility in the header, column `▼` arrows, status bar, and `?`
  help overlay.

### Fixed

- Light-scan memory preflight estimation split into largest sequential unit
  (`×4`) plus compacted retained bytes (`×0.5`) (exposing
  `light_scan_retained_memory_multiplier` in the agent contract and schema),
  duplicated CLI/TUI diagnostic and cache-hit thresholds consolidated into
  canonical exports, Pi fork parent budget aligned with live headroom, and
  provider prompt-cache idle TTL calibrated (60m for DeepSeek disk-backed cache
  vs 5m default).

## [0.9.2] - 2026-11-26

### Fixed

- Project attribution for turn-less and delegated subagent sessions:
  `deriveProjectLinkSnapshot` now resolves `primary_project_id` from a
  session's own linked `project_observation` (and falls back along its
  `delegated_session` parent chain when it has no direct observation), and
  `buildFallbackProjectObservationCandidates` covers turn-less sessions with
  token usage events while still excluding empty zero-usage stubs. Subagent and
  assistant-only token spend now aggregates under the owning project instead of
  falling into `Unassigned`.
- TUI browser and statistics consistency: top-level turn-less sessions carrying
  token usage events now remain visible in the TUI session browser and open
  cleanly from `S:Sessions`; wide `S:Sessions` marks delegated child sessions
  with `sub` in the `Signals` column (matching the CLI); project-less buckets,
  search groups, and turn details align on the `Unassigned` label; and
  zero-turn session detail panels display a canonical `Tokens:` breakdown when
  usage is present.
- TUI Stats and Trace input responsiveness: cached minute-quantized live
  `UsageBreakdownSnapshot` and `SessionTraceReport` lookups in
  `LiteBrowserModel`, scoped `buildSessionTraceReport` extraction to the target
  session family, memoized per-minute date formatting in
  `extractUnfilteredUsageRows`, coalesced redundant repaints during multi-key
  navigation bursts, blocked invisible `E`/`$` edit mode in `Trace`, and
  hardened `KeyDecoder` so SGR mouse wheel events scroll cleanly and broken
  escape prefixes never swallow `Ctrl+C`, `Esc`, or subsequent keys.

## [0.9.1] - 2026-11-25

### Added

- Read-only `cchistory-lite inventory` subcommand: scans local AI agent
  configurations across Codex, Claude Code, Grok CLI, Google Antigravity,
  OpenCode, DeepSeek Harness, and Gemini CLI (with `--home` override, optional
  `--dir` project scope, and repeatable/comma-separated `--agent` filter), emits
  strictly redacted MCP server entries (URL basic auth and query values
  stripped, command secrets redacted, `env_keys`/`header_keys` names only) plus
  local skills, rules, subagent definitions, plugins, and hooks, correlates
  configured clients/servers against recent history tool calls (`--since 30d`
  default, `--no-activity` opt-out), and supports `--envelope --host-id <name>`
  (`schema_version: 1`, `domain: "ai_agents"`, `stale_after_seconds: 86400`,
  `delta: null`, with matching v1 error envelopes on stderr). Passing `--agent
  <tool>` (including aliases `claude`, `agy`, `dsh`) defaults `--dir` to `$PWD`
  (override with `--no-dir`) and focuses terminal output on the requested
  tool(s); passing `--dir <path>` resolves all 5 core tools' native pre-launch
  startup contexts (`startup_contexts`) without flattening tool-specific models
  across Claude Code (`CLAUDE.md` recursive `@import`s, `.claude/rules`
  `paths:`, `settings.local.json`, plugin bundles, 4-tier MCP precedence), Codex
  (`AGENTS.override.md`, 32 KiB doc budget truncation/exhaustion,
  `[projects.<dir>].trust_level` gate, profiles), Google Antigravity
  (`.agents`/`.agent` walk, `skills.json`/`plugins.json` manifests,
  `config.json` plugin override, 24,000-byte rule cap, 20,000-token rules budget
  demotion), OpenCode (3-tier JSONC cascade, `CLAUDE.md` fallback, v1/v2 MCP),
  and DeepSeek Harness (`$DSH_HOME` profiles, Cordis YAML MCP blocks,
  `.credentials.yaml` never-read boundary), while reporting explicit
  `resolution_tier: "basic" | "unsupported"` for other adapters and exiting 2 on
  unknown `--agent` or missing `--dir`.
- Opt-in `ls projects --with-git` metadata inspection: runs bounded, offline-only,
  read-only local Git commands (`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`)
  to attach canonicalized `repo_remote` (`host/owner/repo`, lowercase, `.git`
  and embedded credentials stripped), `branch`, `head_sha`, `head_committed_at`,
  `dirty_files`, and upstream `ahead`/`behind` (also supports `--envelope
  --host-id <name>`, exporting all projects by default unless `--limit` is set,
  and normalizes macOS `/private/tmp` / `/private/var` scope paths).
- Pure offline `merge-projects <file1.json> <file2.json> [...]` command and
  `packages/canonical` reconciliation module: merges multi-host project
  snapshots by canonical `repo_remote` (falling back to normalized directory
  name with `match_kind: "directory_fallback"` for non-Git projects), rejects
  duplicate `host_id` inputs (exit 2), warns on truncated or non-`--with-git`
  snapshots (`git_not_collected`), and reports hosts carrying each project,
  latest-commit host(s), branch/commit divergence, dirty/unpushed/behind/no-upstream
  status, and per-host AI session activity.

## [0.9.0] - 2026-11-25

### Added

- DeepSeek Harness source adapter (`deepseek_harness`, experimental): reads the
  current `session.v4.jsonl` / `session.v4.jsonl.zstd` durability log under
  `$DSH_HOME/sessions` (default `~/.dsh/sessions`). Concatenated Zstandard
  frames are decoded in-process with a truncated-tail recovery diagnostic;
  assistant messages supply per-call usage, native tool error status, and
  reasoning; injected harness context stays collapsed as injected user
  messages; tagged fork-seed prefixes are not projected twice; parent
  `subagent/catalog` evidence links delegated child sessions; unsupported
  physical format versions and malformed records are reported instead of
  guessed.
- OpenCode native SQLite history: reads the current
  `session_v2`/`session_message`/`session_part` store, the pre-split v2 store
  (metadata in `session`, no `seq`), and the 1.2-era
  `session`/`message`/`part` store read-only beside the legacy JSON tree, maps
  parts to text/reasoning/tool evidence with token usage, links `parent_id`
  delegated sessions, and suppresses a leftover JSON session only when the
  SQLite store carries the same native session id, so empty or partial stores
  leave JSON history readable.
- Hermes Agent source adapter (`hermes`, experimental): reads read-only
  `$HERMES_HOME/state.db` and `profiles/<name>/state.db` stores. Live message
  rows supply user/assistant/tool evidence, OpenAI-style tool calls, collapsed
  reasoning and `display_kind` filtering; per-model session usage keeps session
  granularity; `model_config` lineage markers link delegated children while
  branch and compression continuations stay top-level. Older stores without
  title/model-config/usage tables still project their transcript.
- Pi and Oh My Pi source adapters (`pi`, `oh_my_pi`, experimental): read the
  shared Pi-family session JSONL tree and project only the active branch, with
  per-call assistant usage, collapsed thinking, tool calls/results (including
  `isError`), model changes, and independent compaction/branch-summary usage.
  Oh My Pi adds its fixed-width title slot, `title_change`/`model_usage`/
  `reset_boundary` entries, named profile stores, and task children linked from
  `parentSession` + `taskPromptCacheKey`; ordinary forks stay top-level. Both
  honour `PI_CODING_AGENT_DIR` without indexing one installation twice.
- Review hardening across the new sources: Pi/OMP inherited fork prefixes are
  dropped when the parent path is resolvable within the source root (matched by
  entry id + timestamp, never applied to delegated task children), custom Pi/OMP
  roots match `.jsonl` session files without requiring `/agent/sessions/`, Pi v1
  id-less usage is counted once, oversized OMP files resolve their line-2
  session header behind the title slot, and targeted OMP parent reads include
  delegated task children; Hermes decodes `messages.content` via
  `CAST(content AS BLOB)` so Node 22 `node:sqlite` preserves `\x00json:`
  structured messages, keeps merged compaction user turns separate from the
  folded summary, omits hidden bot/cron sessions, and propagates explicit
  `usage_scope: "session"` so session aggregates report `session` granularity
  in `trace` and SQL `calls` without triggering `>200K` per-call pricing tiers
  or misclassifying turn-less per-call delegated sessions; DeepSeek Harness
  decodes concatenated Zstandard frames via RFC 8878 frame boundaries on Node 22+
  with per-record caps, read-budget admission, and `cacheWriteTokens` support;
  OpenCode SQLite preserves per-call `model` and `stop_reason` on `usage_only`
  records, splits record builders into `sqlite-records.ts`, drops the stale
  `opencode_compaction_usage_not_attributed` diagnostic, and prevents
  metadata-only stores from suppressing complete legacy JSON sessions.

## [0.8.3] - 2026-11-21

### Added

- Per-call `SessionUsageEvent` telemetry across `codex`, `claude_code`, and
  `antigravity` with causal tool summaries (`preceding_tool_results` and
  `emitted_tool_calls`, masked and capped per call), native tool error status
  (`tool_result.is_error` and Codex exit codes), step/tool duration (`duration_ms`),
  compaction boundaries, and Claude Code sidecar `subagent_key` isolation.
- Canonical usage diagnostics (`usage-call-evaluation.ts`, `usage-tool-patterns.ts`,
  `usage-anomalies.ts`, `usage-trace.ts`): per-call cache-hit distribution
  (`≥90%` / `50–90%` / `<50%` with `0%`-hit counts), Main vs Subagents role split,
  family rollups, normalized tool/command pattern & tight-window polling-loop
  clustering, 6 typed anomalies (`cache_miss_cliff`, `polling_loop`,
  `context_bloat`, `subagent_fanout`, `high_context_cliff`, `tool_error_loop`),
  and single-session/turn call waterfall tracing with honest `usage_granularity`
  reporting (`call` | `turn` | `session` | `unavailable`).
- CLI `cchistory-lite trace <session_ref|turn_ref>` command (`--include-subagents`,
  `--only-anomalies`, `--limit`, `--offset`, `--json`), `stats` extensions
  (`--session <ref>`, `--by family|tool|turn`, `--anomalies`, and default
  `Cache dist` / `Role split` / top-5 `Anomalies` overview lines), compact
  masked `context.tool_summaries` in `show turn --json`, and `diagnose` / `trace`
  operations in `query` and `shell --json`.
- Finite SQL `calls` collection (`SELECT ... FROM calls ... LIMIT N`) exposing
  per-call usage, cache-hit status, miss cause, subagent role, masked primary
  tool signature, and anomaly tags with full parity against `stats` and `trace`,
  plus an editable `docs/guide/queries/anomaly-calls.sql` template.
- TUI interactive diagnostics (`a:Anom` with `g` cycling `Anomalies`, `Families`,
  and `Tools & Loops`) and full-screen `Trace` call waterfall view (`Enter` from
  Anomalies, `T` from `S:Sessions` or the main browser, `f` anomalies-only, `u`
  subagent toggle, `←/→` narrow column paging, `O` jump to session conversation,
  and a pinned 2-line Selected Call Inspector showing causal tool I/O); TUI date/time
  quadrants now display per-bucket `Hit` cache-hit ratios, `R` is renamed to `Reas`
  (Reasoning), and a fixed bottom abbreviation legend stays pinned across views and filters.
- Official OpenAI `gpt-6.2-sol` (`$2/$10/$0.10`) and `gpt-6.2-astra`
  (`$8/$40/$0.40`) list rates per 1M input/output/cache-read tokens
  (2,565 priced models). `codex-auto-review` stays unpriced: ChatGPT-login
  Codex auto-review is free and has no published independent API unit price.

## [0.8.2] - 2026-11-20

### Added

- Canonical usage diagnostics (`usage-diagnostics.ts`) computing cache hit rate,
  estimated cache savings (list and adjusted USD), `>200K` long-context tier call
  counts, 5-component cost shares, dual-marker period quota pace projection
  (actual spend vs elapsed time), 24-hour activity profiles, effective cost
  multipliers, and enriched `by_session` rollups with subagent and tool counts.
- Hourly and 24-hour clock bucketing (`--by hour`, `--by hour_of_day`, TUI
  `hour` / `hour_of_day` buckets) with automatic switch from `day` to gap-filled
  `hour` on `today`, `24h`, and custom windows within 48 hours, `00–23` clock
  activity charts, plus `--by session` session-level spend/token rankings.
- Terminal visualizations in CLI `stats` and the TUI stats dashboard (`i`):
  5-component cost-mix bar, dual-marker quota pace gauge, cache hit rate/savings
  and `>200K` diagnostics strip, gap-filled time trend sparkline, fixed-column
  TUI quadrants with max-normalized 1/8th-block comparison bars, and a redesigned
  TUI Matrix view (`g` grouping presets, unclipped time labels, `In`/`CR`/`CW`/`Out`/`Hit`/`Mult`/`List$`/`Adj$`,
  narrow `←/→` column paging, and a pinned 2-line selected-row inspector).
- TUI Top Sessions drill-down view (`S`, `Enter` to open the session and `i` to
  return to stats), in-memory pricing config export (`E` with store/source/symlink
  destination checks), clipboard copy (`y` resume command, `Y` turn Q&A via OSC 52
  with native clipboard fallback), exit-and-print resume command (`R`), `--dir`,
  `--stats`, and `--since` startup options, on-demand full-conversation search
  (`Ctrl+F`), and 2-character auto-search for CJK queries.
- CLI flags `--content conversation|prompts`, `--prompts-only`, and
  `--group-by session|message` on `search`; `--full` and `--compact` on `show`;
  and full option forwarding on `cchistory-lite tui` (resolving the sibling TUI
  build directly before falling back to `PATH`).
- Official Google `gemini-4-neon` pricing (`$3/$15/$0.15` per 1M
  input/output/cache-read tokens from `models.dev`, 2,563 models total).

### Changed

- CLI `search` now defaults to full conversation search (titles, user prompts, and
  assistant replies) while staying context-light (`--prompts-only` restores
  prompt/title-only mode; `query`/`shell` retain legacy default unless
  `content: "conversation"` is set).
- CLI `stats` now defaults to machine-wide scope (`--dir <path>` narrows to one
  directory; collection commands remain `--dir=$PWD`).
- `show turn` wraps and prints full assistant replies plus `Resume` commands by
  default (`--compact` restores single-line previews); `export --format markdown`
  includes full user prompts and assistant replies grouped by session while
  remaining context-light.
- No-argument `cchistory-lite` and `cchistory-lite help` print a concise
  human-first command overview, delegating detailed flags to `help <command>`
  (generated from the single-source `agent-contract.ts`) and the machine contract
  to `agent`.

## [0.8.1] - 2026-11-18

### Added

- Refreshed 2,562-model offline pricing catalog with pinned LiteLLM additions
  and official Grok 4.7 Build Fast
  rates, including its distinct long-context prices.
- Generic model-name pricing resolution adapted from ccusage: provider prefixes,
  separator spellings, dates, tool suffixes and configured alias chains resolve against
  the catalog, including Grok Build names without per-version mappings. Fast/Flex prices
  and numeric model versions remain distinct; unknown or ambiguous rates retain unpriced tokens.

### Fixed

- Codex statistics retain calls without assistant text or a user turn, cumulative-only
  counters, and separately billed context compactions. Counter resets, repeated
  notifications and inherited summaries preserve independent-call totals.
- Active Codex rollouts take precedence over matching archived copies; default
  discovery includes archived history while explicit source roots retain their scope.
- Usage date filters follow native call timestamps. Growing checkpoints resolve to
  one complete call before model pricing and context-tier selection.

## [0.8.0] - 2026-11-17

### Added

- Multi-dimensional token, cost, multiplier, and quota statistics across CLI `stats`
  and TUI (`i` overlay), correlating Project × Model × Source × Time (`day`/`week`/`month`)
  with separated cache read/write totals, reasoning double-count reconciliation, and
  `turn_id: null` usage event attribution.
- Bundled offline `models.dev/api.json` pricing catalog snapshot with built-in Gemini
  aliases (`gemini-pro-orchestrator` → `gemini-4-carbon`, `gemini-flash-worker-agy` →
  `gemini-4-hydrogen`), model-name suffix normalization, dual-layer cost output
  (`list_cost_usd` vs multiplier-adjusted `adjusted_cost_usd`), period `quota_percent`,
  and `scripts/refresh-models-dev-pricing.mjs` for manual offline catalog updates.
- CLI `stats` multi-axis `--by` matrix output (`--by project,model,source,day`),
  `--model`, `--since`/`--from`/`--to`, `--tz`, `--week-mode`, `--sort`, repeatable
  `--pricing` / `CCHISTORY_PRICING_CONFIG`, inline `--alias`, `--multiplier`,
  `--cache-read-multiplier`, `--cache-write-multiplier`, `--quota`, `--explain-pricing`,
  `--export-pricing`, explicit working-directory scope notices, and additive `--json` v2
  `matrix`/`breakdown`/`model_resolutions` payloads.
- Lite TUI Plan A interactive `2×2` stats dashboard (`Space`/`Enter` cross-filtering,
  `v` full-width matrix breakdown, `m` live in-memory multiplier/alias calibration
  drawer, `$` inline quota editor, `t`/`b`/`w`/`o` window/bucket/week/sort toggles,
  and `--pricing` / `--quota` startup flags forwarded from `cchistory-lite tui`).
- Direct read-only Antigravity 2.32.1 SQLite history and per-model token usage
  (`~/.gemini/antigravity/conversations/*.db`), including cache reads/writes,
  reasoning output, tool-only turns, and assistant-only delegated sub-sessions.
- Independent native model-call usage events on sessions (`usage_events`) so
  mixed-model user turns attribute token spend to each recorded model in
  `stats --by model` and TUI model rollups while preserving unique turn counts.
- Experimental `grok_bot` source for Grok Bot sidebar agents (`~/agent-data` /
  `~/sand-data`), with SQLite conversation evidence preferred over duplicate JSONL.
- Grok Bot titles prefer `profile.json`, then `SAND_AGENT_PROFILE_UPDATE`, then
  the first real user message; hidden prompts remain injected evidence.

### Fixed

- Lower workspace packages (`domain`, `canonical`, `source-adapters`, `live-runtime`)
  are now explicitly blocked from importing `lite-cli` or `lite-tui` in both
  `architecture-rules.json` and `verify-lite-boundaries.mjs`.
- Lite TUI `contextOverlay` uses a bounded LRU cache that refreshes stale
  overlay entries on targeted rescans, and unlinked bucket activity derives from
  canonical `resolveLatestTurnActivityAt` instead of turn-array tail order.
- Anchored root `tmp/` in `.gitignore` and restored the eight missing sanitized
  Gemini CLI fixture files under `mock_data/.gemini/tmp/`.

- Grok Bot canonical titles use shared masking before truncation for user, profile
  and recovered names. Fully masked titles do not fall back to raw evidence.
- Empty, malformed and non-conversation-only Grok Bot stores allow JSONL fallback
  while retaining unexpected evidence and parse diagnostics. Store preference is
  based on the current parse, so WAL inserts/deletes are visible after refresh.
- Grok Bot hidden-prompt and title cleanup rules apply only to that source;
  other sources preserve literal markers, turn tags and timestamp text.
- Grok Bot store messages with missing or unsupported roles retain unknown
  evidence and diagnostics without suppressing JSONL fallback.
- Opaque Grok Bot `conversation-blobs.db` caches are excluded from companion capture.
- Grok Bot fixtures participate in layout and sanitization validation.

## [0.7.0] - 2026-10-14

### Added

- Agent `read` operations return bounded user/assistant evidence with stable session,
  turn and message references, Unicode-safe continuation and content-bound cursors.
- Query/shell `search` accepts `content: "conversation"` to search full masked user
  and assistant text. Delegated hits appear under the parent while citing the child.
- History JSON responses expose `read` identity and `read_status`, separating known
  source losses, unknown directory attribution and scan limits from SQL coverage.
- Optional `--diagnostics` on CLI history reads and shell emits structured progress,
  stage/attempt timings, live allocation decisions and cache/read identity on stderr,
  preserving stdout results and excluding transcript/tool bodies and query text.
- Conversation search accepts `group_by: "message"` to page older matching answers,
  decisions and reversals within a session while preserving delegated citation identity.

### Changed

- Shell reuses bounded detail snapshots and directly targets sessions resolved from
  the collection. Successful refresh clears detail reuse; failed refresh preserves it.
- Agent guidance leads with bounded evidence retrieval and loads advanced details on demand.
- Evidence pagination prepares immutable content once; bounded page/rank caches and
  stable snapshot-time scores reduce repeated work during a recall session.
- Context-light reads omit discarded tool/system display formatting while preserving
  assistant masking, canonical identity, linking, ordering, tool association and usage.
- AMP and ZCode reuse decoded records with exact byte accounting, and large JSONL uses
  faster delimiter lookup and bounded buffer/tail retention to reduce first-read work.

### Fixed

- A missing session reference in a query/shell detail batch returns an operation-level
  error while preserving valid results; genuine scan failures still propagate.
- Large ZCode databases admit a compact inventory and individual native values instead
  of materializing whole-source message/part bodies. Inventory admission avoids repeated
  body-length calculation and sorting; native sources remain read-only.
- Large Codex, Claude and Factory JSONL parses records as they arrive and checks growing
  record admission during checksum capture and parsing. Small files keep buffered reads.
- Guarded whole-file reads use live allocation headroom instead of the unguarded 64 MiB
  fallback cap; explicit limits and memory protection remain binding.
- The agent schema now agrees with the existing adaptive launcher and live-headroom
  memory policy, without changing the launcher policy.

## [0.6.0] - 2026-09-17

### Changed

- Concurrent native writers are treated as normal. JSONL appends and SQLite
  WAL/SHM updates no longer abort a scan. Version-dependent query
  optimizations fall back to an ordinary read when selection evidence
  changes; the snapshot may lag the writer.
- Preflight memory estimates warn and proceed instead of refusing the whole
  scan. Each payload read is priced against live headroom (temporary input
  bytes are not charged for the rest of the scan). An input that exceeds
  that budget leaves diagnostics; other readable history is retained. The
  watchdog reserve is capped at 512 MiB.
- CLI and TUI launchers grow Node's default heap to half the
  available-memory estimate when that materially exceeds the current
  default. Explicit Node heap flags and `NODE_OPTIONS` are preserved;
  library callers keep the caller heap.

### Fixed

- Reading Cursor / ZCode SQLite while the host app is writing no longer
  fails the scan with `source_read_plan_changed`.
- A large aggregate estimate (for example a 1 GiB file ×4) no longer
  prevents startup. Oversized individual inputs are skipped with
  diagnostics instead of blocking the rest of the read.

## [0.5.0] - 2026-09-08

### Added

- Finite PostgreSQL-style `SELECT` over canonical history: `query --sql`,
  `query --sql-file`, and one complete SQL line in `shell`. Bind `$1…$N`
  with `--params` (a JSON array of scalars). `LIMIT` is required (1–1000);
  `OFFSET`, typed comparisons, `IN`, `BETWEEN`, `LIKE`, and up to three
  `ORDER BY` fields are supported. There is no join, subquery, aggregate,
  mutation, or native SQL execution — the AST is allowlisted and lowered
  into the in-memory collection executor. Guide and bound templates:
  [`docs/guide/query.md`](docs/guide/query.md).
- Query contract `cchistory-lite-query/v3` / `cchistory-lite-query-result/v3`.
  Existing v2 operation batches remain valid. SQL returns selected public
  columns; default `total` is null. `--complete` requests the exact matching
  total and exhaustive diagnostics. `coverage` reports complete vs selective
  execution.
- Shell `--idle-timeout` (default 300 seconds, maximum 86400; `0` disables).
  The timer runs only while waiting for input. A shell opens without scanning
  and prepares on the first valid collection read or explicit `refresh`.
- Native-byte read budgets and `read_budget_exceeded` on the error envelope
  when an admitted source file or SQLite container exceeds the scan budget.
- Metadata-only `sources` (and `ls sources`) by default, emitting
  `cchistory-lite-source-inventory/v1`. `--complete` still runs the counted
  sources report.

### Changed

- Collection commands (`latest`, `ls`, `sample`, `search`, and SQL) share
  one logical query executor. Observable output of existing commands and v2
  JSON is preserved; replaced filtering/ordering/pagination paths are gone.
- One Codex latest-sessions SQL shape can skip full interpretation of older
  sessions after native timestamp bounds are established. Other predicates,
  sources, and `--complete` still take the complete path. File mtime is never
  a conversation-time bound.
- Scan admission prices remaining V8 heap and a corrected macOS memory
  signal (free + inactive pages, not libuv's free-pages-only reading).
  Adaptive heap re-execution and the internal
  `CCHISTORY_ADAPTIVE_NODE_MEMORY_MB` launcher marker are removed. Lite does
  not set the Node heap limit. `sample` and exact-id `show session` still
  bypass the advisory lock, but they no longer skip memory admission.
- Semantic masks, evidence atoms, parsed-session types, and token evidence
  live in `@cchistory/domain`. Adapters stop at the parse boundary;
  `canonical` owns interpretation.

### Fixed

- Directory-scoped JSON now reports `diagnostics.directory_scope`, including
  sessions excluded because they have no working directory. Surfaces do not
  widen scope to recover those rows.

## [0.4.5] - 2026-09-02

### Fixed

- `--dir` now bounds the pre-flight memory estimate to the source files a
  scan would probe for that working directory, including Codex first-cwd
  rejects. Unscoped commands (`sources`, `export`, `--no-dir`) still price
  every regular file under the selected roots.

## [0.4.4] - 2026-09-01

### Changed

- Agent-facing CLI teaching: `--help` now leads with `cchistory-lite agent`,
  `sample`, `--source <slot>`, and `ls sources --limit-files 1` so a
  `head -60` still sees the path. `help <command>` and `<command> --help`
  print that command's contract instead of dumping the full synopsis.
  `--dir` is described as a working-directory filter, not a memory bound;
  scan-guard refusals list the selected source roots and sizes, point at
  `sample` / `--source` / `--limit-files` / `ls sources --limit-files 1`,
  and say when `--dir` is already on. Unknown adapter errors list registered
  slots (`claude` → `claude_code`). `sources` rejects `--dir` / `--no-dir`
  with the next bounded command instead of a dead-end flag error.

## [0.4.3] - 2026-08-31

### Added

- `cchistory-lite agent` prints the versioned machine-readable contract
  (`cchistory-lite-agent/v1`): every command's flags, enums, and defaults, exit
  codes, environment variables, output schemas, the trust model, the
  cannot-do list, and the cost model — with the scan-guard numbers imported
  from the runtime so documentation cannot drift from implementation.
  `agent skill` / `agent guide` print the bundled agent docs. New long-form
  manual `docs/guide/for-agents.md` (data flow, cost model, concurrency
  discipline, error taxonomy, recipes); the guide and the agent skill now
  ship inside the npm package, and `--help` points agents at the contract.
- Scan guard: full scans now fail fast instead of pushing the host into
  swap-death. The V8 old-space ceiling derives from *available* memory (half,
  capped at 4 GiB, floored at 512 MiB, falling back to the old total/2 when
  availability is unknown); an advisory lock in `$XDG_RUNTIME_DIR` serializes
  full scans (30s bounded wait; `sample` and exact-id `show session` bypass);
  a watchdog aborts a scan when available memory drops below
  max(512 MiB, 5% of total); and a pre-flight estimate refuses scans whose
  conservative peak exceeds 75% of available memory (warning above 50%).
  Refusals exit 1 with `scan_guard_refused` / `scan_guard_aborted` in JSON
  mode and teach `--source` / `--dir` / `--limit-files` / `sample` /
  `shell` / `query`. `CCHISTORY_SCAN_GUARD=0` disables the lock, estimate,
  and watchdog.
- Releases are cut by the manually-dispatched Release GitHub Actions
  workflow: `scripts/release-prepare.mjs` validates the version (strict
  semver, strictly greater, no existing tag, non-empty Unreleased), bumps all
  7 package.json files and the baked CLI/TUI VERSION literals, and folds the
  changelog; the workflow runs the four gates, publishes with
  `npm publish --provenance`, then commits, tags,
  pushes, and creates a GitHub Release with the tarball. `RELEASING.md`
  documents the process, and the artifact package.json now carries
  `repository` / `homepage` / `bugs` so provenance links back to this repo.

### Changed

- README install and usage now lead with the published
  [`@cchistory/lite`](https://www.npmjs.com/package/@cchistory/lite) package
  (`npx` / `npm install -g`) now that 0.4.2 is on npm.

- Human CLI collection commands (`ls`, `latest`, `sample`, `search`, `stats`,
  `tree projects`) now default to the current working directory, same as
  `--json` / `query` / `shell`. `sample` no longer stays unscoped. Pass
  `--no-dir` for a whole-machine scan. Human (non-JSON) runs print the chosen
  scope on stderr before the scan starts, or a memory warning when `--no-dir`
  is set. TUI and `export` still scan every selected source.

### Fixed

- Markdown `export` used the full-scan memory estimate (×8) even though it
  discards turn context after projection. It now uses the light profile (×4),
  matching the actual scan; JSON/JSONL export still uses the full estimate.

- `cchistory-lite --help` now documents `--offset`, `--project`, `--by`,
  `--format` / `--out`, and `help [command]`, and no longer mentions a
  nonexistent `--total` flag. A two-way test audits documented flags against
  the real parser in both directions.

- Project last-activity clocks follow the last real turn, not scan-time
  empty-session observations. The TUI and CLI share one relative-time
  formatter; turn-group headers count the contiguous run instead of repeating
  the session-wide total; and the session pane hides 0-turn stubs that have
  no related work.

## [0.4.2] - 2026-08-30

### Added

- `@cchistory/lite` is the public npm package for this release closure.
  `npx @cchistory/lite` and `npm install -g @cchistory/lite` install the same
  CLI/TUI as the extract-and-run tarball. Workspace packages stay private.
  The `lite` bin is an alias of `cchistory-lite`.

### Changed

- The standalone tarball stem is `cchistory-lite-<version>.tgz` (no
  `standalone` suffix). Extract-and-run launchers are unchanged.
- Human-readable CLI collections replace the bold-title/all-gray cards with
  semantic field colors: the title is the only bold field and carries green
  on the identity line after the model; the identity line shows the source
  tool in blue with the model in magenta; working directories are white,
  including the `cd` target inside a resume command; counts, timestamps,
  session references, and the rest of a resume command stay gray. Cursor
  prompt-history fallback sessions omit the truncated `session prompt-h…`
  id and `tokens n/a`. The renderers emit styles directly instead of the old
  regex post-painter, and non-TTY / `NO_COLOR=1` output remains pure text.

### Fixed

- Container sources (zcode, lobechat, and the SQLite parts of hybrid sources)
  no longer attribute the whole database file to one session and 0B to the
  rest. A shared blob's bytes are split proportionally to each session's raw
  record bytes — no extra queries, the records are already in memory from
  parsing — and contributions carry `shared_storage` with the estimated share
  and the container total. SQLite blobs are marked shared even when the
  snapshot currently contains only one session from that store, so Zcode and
  single-composer Cursor workspace DBs render as `≈12KB of 10.0MB db` instead
  of an exact-looking exclusive file size. A filtered leftover session keeps
  its own proportion rather than inheriting the whole database. Session cards
  keep the `≈` marker when the parent also has subagents. Sessions with zero
  bytes omit the storage hint instead of showing `0B`. Atom-based stats (tool
  calls) for container sessions also stay on their own session instead of
  collapsing onto the first record owner.
- Codex session titles no longer take the injected
  `<recommended_plugins>` catalog as the first 72 characters of the user
  turn. That envelope is classified as injected scaffolding, same as
  AGENTS.md and `<environment_context>`, so the card title is the actual
  request.

## [0.4.1] - 2026-08-28

### Added

- `cchistory-lite sample [N]` previews at most N top-level sessions per source
  (default 50) with the same row shape as `latest sessions`. Delegated children
  are replaced by their parent. JSON sets `sampled: true`. This is not a complete
  host scan and does not change `latest` recency.
- Grok `updates.jsonl` `turn_completed.usage` is parsed into turn token totals
  (including `cachedReadTokens` / `reasoningTokens`). Chat-history lines still
  have no native timestamp; turn clocks come from those update events. The
  sidecar is streamed; thought/tool/status events are never materialized as
  raw records.
- Read-only delegated-session family inventory: `ls families`, compact session
  rows with `storage_bytes` / `delegated_child_count` / `family_storage_bytes`,
  and `show session` / `query` family blocks with per-child input/output
  previews, origin paths, token totals, and tool success/error counts. Codex
  and Grok children remain separate sessions; Claude `/subagents/` transcripts
  and Cursor nested `agent-transcripts/<parent>/subagents/` files are inventoried
  as sidecar or path-linked children. Lite still does not delete native history.
- `cchistory-lite shell` holds one directory-scoped snapshot in memory. TTY
  sessions use human subcommands; `--json` or a non-TTY stdin uses JSON-lines
  (`search` / `latest` / `list` / `session` / `replies`, plus `refresh` and
  `exit`). Refresh is explicit.
- `query` operations `latest` and `list` batch recency and collection reads
  into the same scan as search, session, and replies.
- `--no-dir` opts out of the JSON/query/shell current-directory default.
- Vendor-neutral agent skill `skills/using-cchistory-lite/` plus lookup
  recipes in the Lite guide. Copy or symlink the skill directory into a
  host agent’s skill path for auto-discovery.
- Experimental `cursor_agent` adapter reads Cursor Agent CLI transcripts from
  `~/.cursor/projects/<slug>/agent-transcripts/*.jsonl`. It is opt-in via
  `--source cursor_agent` so a default scan does not duplicate the same
  transcripts already merged by stable `cursor`.
- Experimental `grok` adapter reads official Grok CLI sessions from
  `~/.grok/sessions/<encoded-cwd>/<session-id>/chat_history.jsonl`, using
  `summary.json` for title/model/cwd. `signals.json` and subagent
  `meta.json` stay companion evidence; `updates.jsonl` is streamed for
  `turn_completed` usage/clocks and is not captured as a whole-file blob.
  Sibling subagent sessions are linked through `parent/subagents/*/meta.json`
  (and a `session_kind` of `subagent` / `subagent_resume` / `subagent_fork`
  only when that summary also names the parent). Synthetic user rows
  (`project_instructions`, `system_reminder`, …) stay out of UserTurns.

### Fixed

- Targeted `show session sess:…` on source-boundary adapters (Grok, Factory,
  Cursor, OpenClaw, …) probes matching files again instead of parsing the
  whole source. `sample --dir` on Codex applies the first-line cwd preflight
  before the per-source cap, so older in-scope sessions are not dropped in
  favor of newer files outside the directory.
- `sample` ranking inspects at most four candidate files at a time and reads
  each Grok `summary.json` once. `perSource < 1` selects nothing.
- Grok `updates.jsonl` no longer loads the whole event stream into one string
  and then one raw record per line before dropping non-usage events. It is
  also omitted from whole-file companion blob capture; usage still comes from
  the streamed `turn_completed` records.
- Compact family `input_preview` / `output_preview` mask the full spawn text
  before the 240-character cut, so secrets that straddle that cut still match
  the compact templates.
- Targeted `show session` on a delegated parent keeps child sessions
  addressable so family `child_session_ref` resolves, while children stay out
  of top-level collections.
- Family listings overlay the richer child-session contribution when
  parent-side spawn stats are incomplete.
- `cchistory-lite` / `cchistory-lite-tui` launchers report dynamic-import and
  heap-relaunch failures instead of exiting 1 with an empty stderr.
- Compact family `input_preview` / `output_preview` use the same mask templates
  as other compact JSON. `show session` on a delegated child no longer renders
  the parent family's storage and sibling list.
- `ls families` no longer treats Claude message `parentUuid` / sidecar
  `isSidechain` fragments as parent sessions. Sidecar children stay under the
  real parent; unresolved related-work parents stay internal for child-only
  merge and are omitted from family listings.
- The Node `ExperimentalWarning` for built-in `node:sqlite` is documented in
  the README and suppressed before adapters load. Lite still does not create a
  SQLite store; Cursor / Antigravity / ZCode native databases stay read-only.
- `FORCE_COLOR=0` no longer forces TUI color. Only a non-zero `FORCE_COLOR`
  value forces ANSI.
- Cursor Agent `store.db` recovery no longer treats binary blob-graph nodes as
  the user turn. Readable JSON `user_query` messages (or protobuf-style prompt
  fragments when JSON is absent) are projected instead, sibling `meta.json`
  supplies cwd, and the native agent id is shared with matching
  `agent-transcripts` so a default scan does not emit a duplicate garbage
  session. Transcript recency now follows file mtime instead of scan time.
- Delegated child sessions are no longer a Codex-only collection rule. Any
  resolved inbound `delegated_session` whose parent is present in the snapshot
  is kept addressable under that parent and omitted from top-level lists and
  project-browser session rows. Child turns stay on the child and remain
  visible in the parent project bucket. A bare `parent_session_id` on an
  ordinary Grok session is not treated as lineage.
- GitHub Actions governance job sets `package-manager-cache: false` so
  setup-node v5 does not fail when that job never installs pnpm packages.

### Changed

- `--dir` rejects Claude / Factory project folders, Cursor `agent-transcripts`
  slugs, and Grok encoded-cwd trees from the path (relative to each adapter
  root) before opening conversation bodies. Codex `--dir` preflight uses the
  first session cwd line instead of streaming the whole JSONL. Parent project
  folders and later Codex cwd lines are not opened: retry `--dir` at the repo
  root or `--no-dir` if a subdirectory listing is empty.
  `show session sess:…` (including a unique id prefix) no longer does a
  whole-source resolution scan first.
- CLI / `--json` / `query` search now returns one row per top-level session
  (title, `resume_command`, best matching turn). `total`, `shown`, `limit`,
  and `offset` count sessions. The TUI still lists matching turns.
- `--json`, `query`, and `shell` default to `--dir=$PWD`. Human-readable CLI
  without `--json` still scans every selected source. `sources`, `show`,
  `export`, and `tui` do not take that default.
- Grok `--dir` skips sessions whose encoded cwd is known not to match before
  parsing chat history. Uncertain paths still take the full read-only probe.
- Grok `<user_info>` / `<skill_information>` / `<user_query>` envelopes keep
  only the inner query as user-authored text. Session titles participate in
  search matching. Query requests/results are `cchistory-lite-query/v2`.

## [0.4.0] - 2026-08-11

### Added

- The JSON-only `query --request <file|->` command batches ordered search, session, and assistant
  reply reads into one scan. Operation failures remain local to their result while successful
  operations are preserved.
- Public schemas for compact reads, canonical reads, batch requests/results, and structured
  errors now ship in the standalone release artifact.
- The Lite CLI now has `latest [sessions|turns] [N]`, default 20-row limits for `ls`, `--all`,
  and lexical `--dir <path>` filtering across session/project lists, latest results, search,
  stats, and `tree projects`.
- Human-readable list and detail output now uses responsive columns, relative times,
  actionable short references, structured metadata, turn/context summaries, and explicit
  truncation counts.

### Changed

- Bare `--json` now emits the breaking compact `cchistory-lite/v2` contract for agents;
  `--json=canonical` retains full canonical evidence under `cchistory-lite-canonical/v1`.
  Compact and query results mark archived content as `untrusted_history` and omit parser internals,
  tool payloads, system messages, and lineage.
- Codex-injected Skills, permissions, and collaboration metadata are classified as masks instead
  of user-authored request text. Assistant replies now carry complete masked `canonical_text` for
  read-only review workflows.
- CC History Lite now ships as an independent repository. It was extracted from the CC History
  monorepo, which continues to host the Full CLI/TUI, the managed API/web surfaces, and the
  persistent store. The Lite pipeline — `domain`, `canonical`, `source-adapters`,
  `live-runtime`, `lite-cli`, `lite-tui` — carries over unchanged.
- `@cchistory/live-runtime` no longer has a dev dependency on the Full store package. Its test
  suite asserts Lite behavior directly and cross-checks the two Lite entry points
  (`scanLiteHistory` and `buildLiveSnapshot`) against each other, instead of comparing against a
  persisted store. Full/Lite parity remains guarded in the monorepo.
- Architecture rules were trimmed to the four that apply to this repository; the rule covering
  the API/presentation client contract moved out with those packages.
- `show session` with a complete canonical id now scans only that native session. Fuzzy session
  and turn references retain full context only for resolver candidates in a single scan. All
  adapters declare and test file, container, or hybrid targeting, and target misses fail loudly.

### Fixed

- Directory-scoped Codex and Claude Code commands now preflight logical-session metadata and
  avoid fully parsing resolved non-matching sessions, while uncertain cwd evidence falls back to
  the complete read-only probe.

- `runSourceProbe restores Codex checkpoint baselines across appended JSONL` no longer depends on
  wall-clock timing. The incremental-append path is skipped when an appended file reports an
  unchanged `file_modified_at`; a sub-millisecond append lands in the same ISO millisecond, so
  the test now advances the file's mtime explicitly rather than relying on how long the preceding
  probe happened to take.
- `Lite scans explicit roots without creating or reading a Full store` no longer fails on
  case-insensitive filesystems. The test probes a `.CCHistory` case variant and then created
  `.cchistory` non-recursively, which is guaranteed `EEXIST` on macOS and Windows.

## [0.3.0]

Baseline inherited from the CC History monorepo at the time of extraction. See that repository's
history for changes prior to this point.
