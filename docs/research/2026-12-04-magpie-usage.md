---
doc_type: evidence
status: current
authority: evidence
last_reconciled: 2026-12-04
---

# Native token and price comparisons with Magpie

The comparison covers all 21 Lite adapters at baseline `f479365` and Magpie
`v0.1.5535` ([`d1470d21`](https://github.com/yetone/magpie/tree/d1470d21445e80743ccf350964346440c110aec8)).
Each comparison targets native provider responses where the tool logs them (some tools record only
session totals, context sizes, or conversation text). Magpie also logs requests at its own
gateway, while Lite reads native history on disk, including identifiable calls sent through that
gateway.

## Method

Use a separate empty home for each source, copy the selected public or sanitized repository
fixtures into its native layout, and use the same files for both executables. Build
Lite with `pnpm run build:lite`. Run
`cchistory-lite stats --source SLOT --source-root SLOT=ROOT --tz UTC --json`.
For Magpie, enable `mgp sessions read on AGENT`, then run
`mgp usage --csv all` and, where applicable, `mgp sessions --days all --json`.
The Kimi permission key is `kimi`. The desktop and CLI Antigravity permission keys
are `antigravity` and `agy` respectively. Local billing configuration is excluded in
these fixture comparisons. Compare uncached input, cache read, cache write and
generated output for the same evidence. An empty CSV price denotes missing pricing.

The Magpie implementation identifies its request readers in `internal/sessions/calls.go`.
Its Sessions and trace readers have different coverage. The following values are tokens,
with arrows showing Lite before and after the repair on the stated input. “Control” means
the tested input agreed. [Magpie readers and testdata](https://github.com/yetone/magpie/tree/d1470d21445e80743ccf350964346440c110aec8/internal/sessions)

| Lite adapter | Comparable evidence | Findings on the tested files |
| --- | --- | --- |
| Codex | Requests, rollouts and forks | Public compaction 507,763 → 551,178. A parent and fork 362,350 → 228,878. Fork replay 0 → 76,922. Ordinary control 30,600 in both. Match standalone response IDs to checkpoints, recover embedded compaction and exclude inherited checkpoints. Unlike `ccusage 20.0.51` (which ignored standalone `token_usage_record` entries such as `normal-request-copy`), Lite credits genuinely unmatched `token_usage_record` rows because newer Codex builds log and revise real requests that have no matching `token_count`. Discovery covers `CODEX_HOME`, `~/.codex`, hidden `~/.codex*` profiles under `$HOME`, and archives under one unified `codex` source. Both plain and Zstandard rollouts are covered; `.jsonl.zst` requires Node 22.15+ and degrades with a `codex_zstd_unsupported` diagnostic on older runtimes. |
| Claude Code | Requests with message and request IDs | The upstream three-call control agrees at 7,480 and $0.00903. Multiple blocks of the same response can repeat the counters. One-hour cache creation requires a separate rate within the write total. The optional split now survives export and merge. |
| Factory Droid | Session settings, sometimes individual replies | The 149-token control is 32 measured tokens and a 117-token session residual. Settings include cache and output. Adding the full settings to the replies or attaching it to one turn changes costs and attribution. The child-inclusive and last-call counters overlap this evidence. |
| Amp | Lite's native thread messages | No counterpart in the pinned native request reader. The fixture retains 35 tokens. Assistant records with counters can now contribute independently of a user turn. |
| Cursor | Magpie Sessions, Lite chat stores and IDE composer data | No billed counters in the paired chat-store control. Where present, Lite retains native message usage or a composer fallback; context-size-only rows carry no per-component token counts to price. |
| Cursor Agent | Cursor transcripts and shared chat stores | The paired transcript stores conversation text only, so gateway billing stays with the gateway ledger. Explicit assistant usage shares the generic message fix. |
| Antigravity | Separate desktop and agy request readers | Four distinct desktop responses share an execution ID in the 2.23 data. 13,938 → 67,102, including 23,091 with no identified model. Three priced responses sum to $0.03594525. The desktop 2.30 control is 1,207. CLI transcript-only 0 → 39,248. The T3-hosted native CLI control is 1,290 in both. Use response identity and reconcile overlapping DB and transcript records. |
| Gemini | Replayable Gemini CLI trace messages | The legacy no-token sample produces zero. The separate Lite JSONL replay fixture yields 159, including cached input and thoughts. Magpie's trace reader handles message updates and rewinds. Its Requests CSV supplies no matching Gemini series for this comparison. |
| OpenClaw | Native Pi-style assistant entries and Magpie gateway integration | In the cron fixture, two responses with zero user turns supply 0 → 252 tokens (`$0.0045` is retained in raw `reported_cost_usd` evidence, while `stats` prices `glm-5-turbo` at `$0.0004704` from the bundled catalog). No native request row in the pinned Magpie ledger. The separate cron run summary remains automation evidence. |
| OpenCode | Native JSON message/part files and SQLite | JSON 1,480 → 3,600, equal to Magpie. One of two assistant calls was lost during turn/reply projection. Preserve independent usage from message and tool-only rows. SQLite carries assistant and compaction usage. Positive native cost can price an unknown model. |
| CodeBuddy | Native function calls and text responses | The direct subset is 0 → 54,264, equal to two Magpie rows. Lite also reads 54,264 from two gateway-routed responses in the paired fixture. Top-level content, nested usage, revised provider response IDs, and inclusive prompt counters each affect the result. |
| LobeChat | Lite's native exports | No corresponding native Magpie ledger. The repository fixture retains 40. Explicit assistant usage can survive without an attributable user turn. |
| Accio | Lite's native session messages | No corresponding native Magpie ledger. The fixture retains 18,735. Preserve the assistant's usage on text, tool-only and error records, including calls without a user turn. |
| ZCode | Legacy and newer OpenCode-family databases | The small Lite fixture goes from 18 to 14. Its prompt includes the cache and reasoning is already in generated output. On a shared database with 5,000 prompt and 10 generated tokens on the message, both CLIs report 500 uncached, 3,000 cache read, 1,500 cache write and 10 output. Mixed migration tables and copied fork records require checking message identity. The smaller fixture records its counters on a step-finish part, which supplies no Magpie CSV row. |
| Kimi | Native wire responses, compaction, subagents and fork boundaries | Upstream `kimi-code-sessions` goes from 2,692,731 to 3,344,590, matching 48 Magpie requests and its Sessions total. Both resolve $0.3074778 for K3. The other 2,854,255 tokens have an opaque coding-plan model ID. The separate `kimi-code` calls corpus agrees at 58 requests and 3,715,571. Kimi Work wires containing only an alias use the model mapping in the available local configuration. |
| Grok | Native completion updates and per-model counters | The updates-only control goes from 0 to 4,460, matching all five Magpie rows by token component. In the native sample 18,861,075 → 29,266,605. Previously the parser dropped extra completions and completions without a reply. Cached prompt tokens were also charged as ordinary input. One completion can summarize several calls. |
| Grok Bot | Lite bot store and transcript fallback | Separate producer from Grok CLI. The bot fixture records no token usage, and Magpie has no native reader for it. |
| DeepSeek Harness | Native per-call usage | Control 68,314 in both, with 1,234 on an unpriced model and $0.00349998 estimated for the priced portion in Lite. Cached tokens and reasoning already agree. |
| Hermes | Magpie Sessions and Lite SQLite usage by model/task | 3,828 → 4,408, matching Sessions. Main-model rows can cover only part of the session. Add the positive component residual after main calls, then add independent auxiliary work. The native Requests CSV has no equivalent row. |
| Pi | Messages, usage entries, subagent summaries | The 4,466-token control agrees. Nested tool-result counters can repeat the child file's calls. The public parent/child regression agrees at 27,871. Model inheritance can recover previously unpriced work. Gateway-only differences depend on the selected ledger. |
| Oh My Pi | Pi-family messages, model_usage, compaction and fork history | Public controls agree at 2,436 and 1,234. The Lite fixture has 1,794 vs Magpie's 1,646. Two distinct sessions have the same short entry ID, timestamp and 148-token count but different prompts and replies. Both have independent evidence. |

## Pricing rules and comparison scope

Token counts can match while USD totals differ:

- For models covered by the bundled catalog or `--pricing` overrides (with component token breakdowns), Lite computes USD from catalog/override rates, splits 5-minute vs 1-hour cache writes, applies per-call context tiers, and evaluates component multipliers (`In×`/`CR×`/`CW×`/`Out×`/`R×`).
- When a native adapter extracts a positive `reported_cost_usd` for an unpriced model (or a total-only/cost-only record without component token breakdowns), Lite uses that native figure as a fallback instead of reporting `$0`.
- External flat billing digest `entries[]` (for example OpenRouter CSV exports) keep `reported_cost_usd` authoritative even for known models, splitting the 5-part cost mix by catalog unit-price weights when known.
- User pricing overrides take precedence over bundled catalog rates; bundled subscription-plan entries with all-zero tariffs are excluded before prefix fallback so dated variants resolve to paid base entries (for example `qwen3-max-2026-01-23` → `qwen3-max`). Explicit pricing rules adjust list cost separately.

When reconciling per-request figures between Lite and Magpie, align local timezone dates, source roots, session IDs, and model IDs, and compare Lite list cost against Magpie before applying custom pricing rules. Gateway-only requests without local token logs appear only in the gateway ledger, and Magpie skips locally logged gateway-routed calls in its native reader to avoid double-counting. All totals above come from the 24 fixture runs (excluding live host directories and provider invoices).

## Verification

The paired CLI run covered 24 fixture configurations across all 21 slots (including separate
Antigravity CLI, Claude public, and Gemini JSONL inputs) with zero canonical projection issues.
Targeted regressions also cover mixed-schema ZCode databases, delayed Codex model attribution,
out-of-order Codex request revisions, packed `.jsonl.zst` decode caps, zero-store skipping of
bad supplemental roots, and multi-level Pi / Oh My Pi child-run reconciliation.

Checks passing after post-review hardening: `pnpm test` (1,035 tests + dependency boundaries),
`build:lite`, `verify:governance`, `mock-data:validate` (240 files), and `verify:lite-artifact`
(packaged CLI and TUI).
