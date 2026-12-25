# Project work

## Current work — 2026-12-25 Usage friction remediation

Owner direction & decisions (verbatim, 2026-12-25):
> cchistory-lite最近一个月的所有使用，有什么摩擦？你去翻一翻这个项目的所有历史会话，以及所有主机最近调用cchistory-lite 的对应的session的详情，给我做个汇总
>
> 我认为这些确实是比较严重的摩擦，需要好好设计然后修复
>
> 1. 选项A，但loss_audits需要保留关键样本，最好不是直接完全返回空数组。可以保留有代表性的样本（比如不超过20条）
> 2. 选项A
> 3. 选项B

Three-perspective pre-code judgment:
- **Executor**: Preserve all six product invariants (zero-store, read-only SQLite/sources, one-way layering, canonical semantics, parse-boundary adapters, zero fake `UserTurn` synthesis for delegated subagents). Keep `auditProjectionConsistency` at 0 issues.
- **Collaborator**: Ship all four code slices (`Antigravity` read-only `conversation_summaries.db` pre-indexing + exact-probe deadlock removal + `--limit-files` recency ordering; `show session --full --json` + delegated subagent observability + Antigravity tool status decoding + cross-platform mixed `query`; default `--json` diagnostics slimming + bounded stratified v3 `loss_audits` + `stderr` hygiene + Antigravity false-warning elimination + `stats` `usage_diagnostics` collision fix; `EPERM` single-source graceful skip + `EPIPE` clean exit 0 + `ls --since` + `show --dir`/`--no-dir` + `export --dir`/`--session`), plus host-side skill mount and `am4` legacy CLI unlink.
- **Architect**: Keep Antigravity pre-indexing strictly in `packages/source-adapters/src/platforms/antigravity/{summary-index.ts,plan-selection.ts}` (read-only metadata facts only, with bidirectional parent/child family closure, WAL-aware mtime, unindexed `.db` lightweight header probing, and graceful fallback when `conversation_summaries.db` or `parent_conversation_id` is absent); keep scan planning in `packages/live-runtime` and canonical projection subsetting (`expandDelegatedSessionIds`, `reconcileProjectsForSessionSubset`) in `packages/canonical`.

Status: **implemented and verified** (working tree ready for owner commit/push/release approval).

Verification (2026-12-25, Wave 1 + Plan C F1–F4b):
- `pnpm run build:lite` passed across all 6 workspace packages.
- `pnpm test` (`verify:lite`) passed across all 6 workspace packages plus `verify-lite-boundaries.mjs` and pricing tests with zero projection issues.
- `pnpm run verify:governance` passed (14 JS tests, 5 Python tests, 5 architecture rules across 286 rule-file matches, `check_docs.py`: 44 docs, 23 adapters).
- `pnpm run verify:lite-artifact -- --skip-build` passed (standalone tarball and local npm install).
- Multi-host packaged-artifact verification (`amm`, `am4`, `ve4-sp`, `t-4`):
  - `amm`: `ls sessions --dir <repo> --json` 59.71s → ~4.5s; `show session sess:antigravity:51dc7508 --full --json` 50.16s → ~1.1s; `ls sessions --no-dir --since 7d` 67.1s → 26.4s (Antigravity 51.6s → 20.3s via F4b selective `step_payload`; Codex pruned 117/117 `.jsonl.zst` via F4a; warnings 223 → 0); `stats --no-dir --since 24h --by source,model --json` 3.41 MB → 57 KB (F2); `show session <codex-id> --dir <wrong> --json` exit `2` / `reference_not_found` (F1).
  - `am4`: `ls sessions --no-dir --since 7d` 33.3s → 21.5s (Codex 19.7s → 7.9s with 886/887 `.jsonl.zst` pruned; warnings 576 → 0); `stats --no-dir --since 7d --by source,model --json` 3.97 MB → 53 KB; `show session <codex-id> --dir <wrong> --json` exit `2` / `reference_not_found`.
  - `ve4-sp`: `ls sessions --no-dir --since 30d` 1.59s, warnings 35 → 0; `stats --no-dir --since 30d --by source,model --json` 26.9 KB; `show session <codex-id> --dir <wrong> --json` exit `2` / `reference_not_found`.
- Closed-loop fresh-context Blind Review: Wave 1 R1 → R2 passed (**Go**); Plan C R3 → R4 passed (**Go**, closing both P1 findings in `state-index.ts` plus all 3 P2 findings with regression tests and 0 new issues).

## Previous work — 2026-12-12 Recall and usage correctness

Owner direction (verbatim, 2026-12-12):
> 我授权6.3 astra max 改仓库，你把前3次发现的问题给它，让它按自己的理解和思考去做修复

- **Executor:** keep one read-only, in-memory implementation in canonical. Page the complete
  search union, follow actual child evidence, and carry usage identity through windowing.
  Keep the existing defaults for strict lexical search, directory scope and full trace output.
- **User:** a hit must lead to its evidence, including corrections in later messages; overlapping
  reports must not change measured tokens or turn counts. A day total is not a noon call.
- **Reviewer:** compare real entry points with isolated generated records. Check reply-only
  pages past 100, assistant-only children, mixed/no-local toggles, mismatched and stale anchors,
  overlapping and adjacent digest windows in both orders, and both sides of the calendar cap.
  Old slices without event identities remain explicitly uncertain; do not guess at overlaps.

Scope: local repairs and backward-compatible opt-ins only. No release, store, default broadening
of reads, or inference of a final decision from a lexical mention. See
[agent evidence](docs/guide/agent-evidence.md) and [usage digests](docs/guide/lite.md).

Implementation verified locally on 2026-12-12 against isolated generated inputs and
`mock_data/fixtures/agent-evidence` (not personal history). `pnpm run build:lite`,
`pnpm test` (1,078 passed, none skipped), `pnpm run verify:governance`,
`pnpm run mock-data:validate` (255 files), and `pnpm run verify:lite-artifact -- --skip-build`
on the fresh build passed. Real CLI pages returned 50/50/37 distinct reply-only matches.
The PTY showed all 137, opened the child answer and exited on both q and Ctrl+C. The
terminal previously printed the release notice while leaving stdin active; the TUI now
releases its own input handle. Reversed and re-exported same-log windows preserved totals,
including 160 generated slice combinations (seed 131213). No release or owner sign-off.

## Previous work — 2026-12-05 Roadmap toward v1.0.0

Owner direction & selections (verbatim, 2026-12-04 / 2026-12-05):
> 思考一下项目接下来的发展方向
>
> 偏向大众开源产品（冲 v1.0）：优先推进「契约瘦身定 v1.0 → 零落盘扫描提速 → 补 Cline 等高频工具适配 → 更新 README.md 叙事（聚焦 3 个最直观场景而不是罗列功能）」。
>
> 方案 B：保持完全无后端部署，但在 Lite 里增加一个“一次性生成单文件静态 HTML 年度/体检报告”的导出命令，适合偶尔分享或大屏精读，不维护常驻服务。
>
> 直接并入下一次发版
>
> 节奏 1（先稳底座，按序推 v1.0）：M1 契约与拆分 → M2 提速 → M3 Cline → M4 静态 HTML 报告 → M5 README 与 v1.0.0。代码最干净，但 HTML 报告会排到中后期。
>
> 出一个中文出一个英文吧，默认中文
>
> 可以，并且最好带点图片

Three-perspective pre-code judgment:
- **Executor**: Preserve all six product invariants (zero-store, read-only sources, one-way layering, canonical semantics, parse-boundary adapters, no mutation surface). Fold the three post-`v0.9.5` commits (`64c6e66`, `21b972e`, `d683e64`) into the next release rather than cutting an interim `v0.9.6`.
- **Collaborator**: Execute M1–M5 sequentially as independently verifiable slices. Hold M4 HTML visual/interaction design behind the [AGENTS.md](AGENTS.md#visual-changes) review gate with rendered screenshots before editing surface HTML/CSS.
- **Architect**: Split the four largest production hubs (`apps/lite-cli/src/index.ts`, `packages/live-runtime/src/index.ts`, `packages/source-adapters/src/core/probe.ts`, `packages/source-adapters/src/core/parser.ts`) into cohesive capability modules (<500 LOC where practical, top-of-file responsibility headers, no catch-all directories) before adding M2–M4 behavior. Keep upstream format-drift diagnostics pure in `packages/canonical`.

| Milestone | Scope | Status |
| --- | --- | --- |
| **M1 — Contract tightening & hub modularization** | Remove unreferenced legacy `query-v1` / `query-result-v1` schemas, enforce 1:1 parity between `schemas/`, `agent-contract.ts`, and `verify-lite-artifact.mjs`, split the four >2,000-line production hubs with zero behavioral regressions, clarify `v1.0` adapter tier expectations, and add canonical upstream format-drift warnings. | **committed on `main` (`adc85df`)** |
| **M2 — Zero-store scan speed** | Implement D1 (skip full context node construction in `contextMode: "none"`), optimize hot-path regex/mask scanning, add conservative time-window archive pruning for windowed `stats` reads with safe fallback, and benchmark before/after cold-scan latency and peak RSS on fixed corpora ([2026-12-05 M2 scan speed](docs/research/2026-12-05-m2-scan-speed.md)). | **committed on `main` (`d57a8ad`)** |
| **M3 — High-demand adapter coverage (Cline & Roo Code)** | Implement native read-only `cline` (VS Code/fork task files + Cline CLI) and `roo_code` (shared `cline-family/` reader with post-`v3.29.5` cache normalization and Boomerang delegation) adapters with sanitized fixtures, zero projection/drift issues, and usage reconciliation ([2026-12-05 Cline & Roo Code storage](docs/research/2026-12-05-cline-roocode-storage.md)). Keep remaining 7 long-tail candidates demand-driven. | **committed on `main` (`553054e`)** |
| **M4 — Self-contained static HTML annual & audit report** | One-way offline single-file HTML export (`cchistory-lite report [output.html]`, Direction B warm narrative briefing in [`docs/design/DESIGN.md`](docs/design/DESIGN.md)) with bilingual `--lang zh|en` output (default `zh`), combining `stats` (53-week calendar micro-treemap, monthly/24h rhythm, 5-part cost mix, multi-dimension breakdowns with Focus+Context, ranked anomalies, multi-host `--digest`) and optional `--with-inventory` startup-context audit, strictly prompt-free/path-free by default with `--anonymize` and `--json` (`cchistory-lite-report/v1`). Verified live in desktop (`1440×900`), half-screen (`800×900`), and mobile (`390×844`) viewports. | **committed on `main` (`9a6f1a9`)** |
| **M5 — Pre-1.0 narrative & release** | Rewrote `README.md` around 3 immediate user journeys, refreshed the competitor matrix (`Omnilogue`, `cass`, `ccusage`), added 4 sanitized real TUI and bilingual HTML preview screenshots under `docs/assets/`, updated `CHANGELOG.md` `## [Unreleased]` (including `d683e64` and `3fa520d`) plus bundled agent docs/npm README for CI `0.10.0` dispatch (`RELEASING.md`) ahead of `v1.0.0`, and verified `release:prepare -- 0.10.0 --check-only` plus all build/test/governance/artifact gates. | **committed on `main` (`7be8706`, hardened in `3fa520d`); ready for `v0.10.0` release** |

## Previous work — 2026-12-04 Native usage reconciliation with Magpie

> 评估所有其他cchistory支持的agent, 分析差异,是否有相关\相似情况,我看到了这三个问题是因我那台机器上只看了这三个agent,但不代表问题不存在.我需要你处理所有其他相关相交场景. 全部对比完了之后, 进行修复
>
> 可以并行修复,但并非所有适配器都有问题,也并非所有适配器都和magpie 有交集

The comparison covers all 21 registered adapters against Magpie `v0.1.5535` (`d1470d21`).
Initial repairs landed in `64c6e66`; post-review hardening landed in `21b972e`, followed by light-scan memory calibration and logical-session grouping expansion in `d683e64`, resolving all confirmed P0/P1/P2 findings under the owner's 4 explicit design decisions:

1. **Pricing precedence (Plan A)**: known models use Lite catalog + `--pricing` overrides +
   context tiers + 1h cache-write rates + component multipliers; native `reported_cost_usd` is a
   fallback for unpriced or cost-only/total-only rows; external flat billing digest `entries[]`
   stay authoritative with unit-price-weighted 5-part splits; zero-tariff `-plan` catalog stubs
   are excluded before prefix fallback.
2. **Single-slot multi-root discovery**: unified `codex` and `kimi` back to 1 `SourceDefinition`
   per slot + `getSupplementalSourceRoots` (matching `antigravity`/`pi`/`oh_my_pi`), threading
   `homeDir`/`env`/`platform`/`appDataDir` cleanly and fixing cross-platform Cindy/Kimi Work
   discovery on macOS.
3. **Narrowed Codex homes & single-root Zero-Store skip**: `codexRolloutHomes` scans explicit
   `CODEX_HOME` and hidden `~/.codex*` under `$HOME` only (no dotless `codex*` or `CODEX_HOME`
   parent-dir siblings); any supplemental root failing `assertLiteSourceRoot` is skipped
   individually with a `supplemental_root_skipped` warning audit instead of aborting the scan.
4. **Adapter & canonical correctness**: fixed Codex pairing/revision/`compacted`/`.jsonl.zst`
   decode-cap bugs, CodeBuddy Anthropic exclusive `input_tokens`, ZCode v2 `forkOrigin` +
   multi-`step-finish` accumulation, Grok fallback double-counting, Hermes IEEE-754 float dust,
   Pi recursive multi-level reconciliation & probe-boundary path resolution, Claude 1h dedup,
   model fallback across independent usage events, and `beginScanGuard` / multi-root dedup
   cleanup.

Baseline numbers, paired fixture totals, Codex divergence notes (`ccusage 20.0.51`), and
per-source changes are in [comparison with Magpie](docs/research/2026-12-04-magpie-usage.md).
Status: **committed on `main` (`64c6e66`, `21b972e`, `d683e64`); folded into next release**.

## Previous work — 2026-12-01 Multi-host usage digests and calendar micro-treemap view

Status: **implemented and verified** (working tree ready for owner review; commit/push pending authorization).

Owner request & decisions (verbatim, 2026-12-01):
> 我计划做一个stats的日历热力图的view，并且支持联动其他的数据源，主要的背景是，一年快结束了，我想看看我到底支出了多少token以何种方式支出，但是缺少一个好的统计。我有不同的主机，甚至有些主机是单纯地把数据备份下来了放在别的位置来进行rotate，所以我想要可以通过命令在其他主机/位置收集必要的摘要信息，然后在本机就可以合并展示。
> 想想这个要怎么设计？
>
> 方案 B（只做 CLI + TUI 纯终端）
> 选项 1（打通本机 + 多台主机 + 轮转备份目录的全部 21 个原生适配器摘要合并，同时在 UsageDigestV1 协议里预留 granularity: "day" 与可选 reported_cost_usd 字段并写清最小 JSON 规范）
> 另外，`--year 2026` 这个参数不好，我认为应该是start 和end，只是year作为一种封装而已
>
> 我想要类似github那种砖墙一样的每列一周的网格日历热力图，TUI不好做吗？
>
> 同意，考虑到会有不同的来源参与计算，可以把每一个格点都变成粗略的treemap（不用太精确），而颜色代表分类吗？这样就可以像现有的组合一样按工具分类、按project分类、按model，甚至按source分类？
> 我可以接受这个砖墙稍微大一点，另外， 我认为它应该支持不同的时间范围展示，砖墙始终居中，放不下也不换行，最大一年，那是用户的事情，让用户左右来滑动
> 以及，砖墙下面也要有一些简单的统计信息，毕竟是作为特殊的“年度报告”的功能，它可以复用stats已有的filter和计价调整之类的。
>
> 同意，做吧！
>
> (Follow-up visual refinement approved, 2026-12-02) 方案 A / A-紧凑（1 天一格的 `3×1` 24 级 / `2×1` 16 级水平 1/8 块连续切色砖，支持按 `z` 在 `3×1`/`2×1`/`1×1` 间切换）+ 满砖画分类占比、4 档颜色明暗表当日用量（按 `u` 切全饱和纯占比）。
>
> (Color & perception refinement approved, 2026-12-02) 方案 1：严格 OKLCH 等亮等色度深/浅两套色板（深色 L* 19→39→59→79，浅色 L* 85→67→49→32，同档跨色相极差 ≤ 2.7 L*）+ 单色格改用 SGR 背景色避免 iTerm2 Minimum Contrast 篡改 + 补齐 TrueColor 终端识别（`getColorDepth()` / `TERM_PROGRAM`）+ `u` 键三态（`shade` / `split` 分类+纯灰热力解耦 / `flat`）+ `D` 键 / `--calendar-theme` 深浅主题切换。
>
> (Restrained 3-color & non-glare refinement approved, 2026-12-02) A 和 D 都可接受，收敛至最多 3 色建立清晰视觉重点（Top 1 蓝 + Top 2 暖琥珀 + 中性白作 Other，跨色极差 ≤ 0.7 L*）；`u` 键三态切换「压暗低饱和实心 1/8 砖（D，L* 13→52） / 镂空网点 `░▒▓█`（A，透明底呼吸感） / 克制等亮 `flat`」。
>
> (Default stipple, non-yellow 3-palette cycling, and decluttered layout approved, 2026-12-02) 把 `stipple` 设为默认；蓝色之外的第 2 配色去掉黄色，支持 `sage` 绿 / `rose` 柔粉 / `teal` 薄荷青三组等明度色板（`p` 键 / `--calendar-palette` 实时切换对比）；页面采用「清爽分层」精简周边重复文字、隐藏空筛选行与无关 Quad 栏位、合并图例与密度尺、底部收敛为 2 栏 3 行摘要。
>
> (Sage default & Antigravity 4x rule retirement approved, 2026-12-02) 确认 `sage` 绿作为默认配色；注释掉内置 `builtin:antigravity-agent-4x` 规则并提交当前已验证改动。
>
> (Stats Tab bottom action drawer & 0:Overview navigation approved, 2026-12-02) 整个 Stats 模块统一区分常用与不常用按键：顶栏将 `Quad` 明确改为 `0:Overview`（`0` 键全 Stats 通用回总览，避免与 `q` 退出撞键），底栏精简为常用键 + `Tab more` + `0/Esc overview`；按 `Tab` 在图表/砖墙下方原地展开底部命令抽屉（切换视图置顶、打开时屏蔽小写 `q` 误退、外观类开关实时预览不遮挡上方图表；Calibrate 用 `p` 或 `Tab`→`p` 切 Rules/Models 栏），并给 `onData` 补上异常防闪退保护。

Outcome:
1. **Zero-store cross-host & rotated-backup usage digests (`cchistory-lite-usage-digest/v1`)**:
   - Export compact, zero-transcript usage digests (`stats --export-digest <file|->`, gzip when ending in `.gz`) with `--host-id`, `--origin`, `--home <backup-home>`, repeatable same-slot `--source-root <slot>=<path>`, optional `--with-git` remote canonicalization, and unified `--start`/`--end` (plus `--from`/`--to` compatibility and `--since year|365d|90d|180d|YYYY`).
   - Support external sources natively in the same schema (`granularity: "call" | "session" | "day"`, optional `reported_cost_usd`) without storing credentials or calling external APIs.
   - Load one or more digest files or directories (`--digest <file|dir>`, repeatable; `--no-local` to omit local live scan) in CLI `stats` and TUI `tui --stats`, deduplicating overlapping rotated backups in memory by `(source_platform, native_session_id, first_event_ts)` while preferring the more complete/newer session copy and reporting exact dedup counts.
   - Decode merged digests directly into canonical `UsageAggregationRow[]` so all existing pricing rules, built-in multipliers, `>200K` tiers, `host` / `role` dimensions and filters, and TUI `m:Calibrate` work uniformly.
2. **Centered brick-wall calendar micro-treemap view (CLI & TUI)**:
   - Pure canonical `buildUsageCalendar` over any `(start, end)` range capped at 1 year (366 days / 53 weeks per wall), computing quantile fill levels (1–4 sub-blocks), 2×2 largest-remainder category allocation across `source | model | project | host | role | mix | intensity`, active days, streaks, peak day/month, and top-6 + other color buckets.
   - TUI `C:Calendar` tab rendering a centered `2×2` foreground-only half-block (`▄`/`▀`) brick grid with clean grout, zero-shift focus frame (`▕▄▄▏`/`▕▀▀▏`), never wrapping (panning horizontally via `←/→` and `H/L` when wider than terminal, `[`/`]` across adjacent year windows when span > 1 year), `g` color-by cycling, `u` scaled vs full fill toggle, `M` metric toggle (`Adj$`/`Tok`/`List$`/`Calls`), `z` compact 1-row toggle, `1`–`6` direct category filter toggles, `Space`/`W`/`N` day/week/month pinning, and a compact annual-report summary below the wall sharing all `stats` filters and pricing calibration.
   - CLI `stats --calendar` (with `--calendar-by`, `--calendar-mode`, and `--json`) rendering the centered brick wall, annual highlights, spend mix, top breakdown, and digest source/dedup audit.

Pre-code judgment: preserve zero-store, read-only sources, one-way layering (`domain` <- `canonical` <- `live-runtime` <- `lite-cli`/`lite-tui`), and zero HTML/CSS; verify with sanitized fixtures, unit/integration tests, real built CLI/TUI execution, `build:lite`, `pnpm test`, `verify:governance`, and `verify:lite-artifact`.

Implemented slices:
1. **Domain contracts (`@cchistory/domain`)**:
   - `packages/domain/src/{usage-digest.ts,usage-calendar.ts,usage-pricing.ts,index.ts}`: added `cchistory-lite-usage-digest/v1` compact session & external flat-entry schema (`granularity: "call" | "session" | "day"`, optional `reported_cost_usd`), `UsageDigestMergeSummary` / `UsageDigestSourceAudit`, `UsageCalendarSnapshot` / `UsageCalendarDayCell` / `UsageCalendarHighlights`, `"role"` rollup dimension, expanded `UsageTimePreset` (`90d`, `180d`, `365d`, `year`), and optional `by_host` / `by_role` / `digest_merge` on `UsageBreakdownSnapshot`.
2. **Canonical semantics (`@cchistory/canonical`)**:
   - `packages/canonical/src/{usage-time.ts,usage.ts,usage-call-evaluation.ts,usage-pricing.ts,usage-breakdown.ts}`: added `90d`/`180d`/`365d`/`year`/`YYYY`/`YYYY-MM` window parsing, `roles` filter & `"role"` dimension, authoritative `reported_cost_usd` billing support, case-insensitive project label/remote filtering, and `computeUsageBreakdownFromRows`.
   - `packages/canonical/src/{usage-digest.ts,usage-digest-merge.ts}`: pure zero-I/O `buildUsageDigestV1`, `parseUsageDigestInput`, and `mergeUsageSourcesToRows` with `(source_platform, native_session_id, first_event_ts)` overlapping-session deduplication, Git remote inheritance, viewer-timezone re-bucketing, and external flat-entry decoding.
   - `packages/canonical/src/{usage-calendar.ts,usage-calendar-treemap.ts}`: pure `buildUsageCalendar` (capped at `MAX_CALENDAR_DAYS = 366`), quantile thresholds `[P25, P50, P75]`, top-6 + `other` palette slots, `allocateBrickBarCells` (1/8th horizontal sub-unit largest-remainder partitioning enforcing ANSI's 2-color-per-cell limit across arbitrary brick widths), streaks/peaks, and `shiftCalendarWindow`.
3. **Runtime I/O & multi-root deduplication (`@cchistory/live-runtime`)**:
   - `packages/live-runtime/src/{usage-digest-io.ts,index.ts}`: zero-store-guarded `loadUsageDigests` (file/dir, `.json` + `.json.gz` bounded at 256 MiB uncompressed), `writeUsageDigestFile`, `collectLocalProjectGitRemotes`, `createMergedUsageDataset`, repeatable same-slot `--source-root <slot>=<path>` resolution, and `deduplicateOverlappingMultiRootPayloads`.
4. **CLI & TUI surfaces + schemas & docs (`@cchistory/lite-cli`, `@cchistory/lite-tui`)**:
   - `apps/lite-cli/src/{index.ts,stats-command.ts,stats-render.ts,stats-calendar-render.ts,json-v2.ts,agent-contract.ts}`: wired `--start`/`--end` (aligned with `--from`/`--to`), `--host`, `--role`, `--by host|role`, `--home`, `--digest`, `--no-local`, `--export-digest`, `--host-id`, `--origin`, `--with-git`, `--calendar`, `--calendar-by`, `--calendar-metric`, `--calendar-fill`, `--calendar-mode` (`auto|3x1|2x1|1x1|treemap|compact`), centered 1/8th-block shaded CLI calendar + annual summary renderer, `cchistory-lite/v2` no-local JSON compliance, and TUI flag forwarding.
   - `apps/lite-tui/src/{colors.ts,model.ts,stats-query.ts,stats-state.ts,stats-render.ts,stats-calendar-render.ts,render.ts,input.ts,index.ts}`: added `[C:Calendar]` view with centered, never-wrapping Mon–Sun 1/8th-block proportional bricks (`3×1` 24-step default, `2×1` 16-step square, `1×1` 7-row compact via `z` / `--calendar-mode`), 4-level luminance volume shading (`u` toggles flat peak brightness), horizontal panning (`←/→/↑/↓`, `H`/`L`, `PgUp`/`PgDn`), single-row zero-displacement focus frame (`▕██▌▏`), period shift (`[`/`]`), `g`/`M`/`1`–`6`/`Space`/`W`/`N` bindings, adaptive 3/2/1-col clipped annual report footer, shared filters (`H:`/`R:`/`Range:`), and live `m:Calibrate` reuse.
   - Added `schemas/cchistory-lite-usage-digest-v1.schema.json` and updated `docs/guide/lite.md`, `ARCHITECTURE.md`, `docs/contracts/empirical-constants.md`, `CHANGELOG.md`, `README.md`, `skills/using-cchistory-lite/SKILL.md`, and `scripts/verify-lite-artifact.mjs`.

Verification (2026-12-02, runtime 0.9.3):
- `pnpm run build:lite` passed across all 6 workspace packages.
- `pnpm test` passed **997 package tests** (`@cchistory/domain` 106, `@cchistory/canonical` 198, `@cchistory/source-adapters` 341, `@cchistory/live-runtime` 153, `@cchistory/lite-cli` 88, `@cchistory/lite-tui` 111), 4 catalog tests, and `verify-lite-boundaries.mjs` with zero projection issues.
- `pnpm run verify:governance` passed (14 JS tests, 5 Python tests, 5 architecture rules across 201 rule-file matches, `check_docs.py`: 40 docs / 21 adapters / 37 advisories — zero new monolith advisories).
- `pnpm run verify:lite-artifact -- --skip-build` passed (standalone tarball and local npm install, including `cchistory-lite-usage-digest-v1.schema.json`).
- `pnpm run mock-data:validate` (234 files) and `git diff --check` passed.
- Real built-CLI and built-TUI smoke verification exercised `--export-digest .json.gz` across overlapping Codex + Claude fixtures, merged with an external OpenRouter daily billing digest (`reported_cost_usd`), confirmed exact deduplication (`retained_sessions: 7`, `deduped_sessions: 4`), `cchistory-lite/v2` JSON output, centered CLI calendar rendering, and non-TTY TUI `C:Calendar` frame rendering.

## Previous work — 2026-12-01 Gemini CLI and agy session compatibility

Status: **implemented and verified**; commit and push authorized. Release pending.

Owner request (verbatim):
> 先调研 gemini cli 和agy cli的数据存储和分布,然后做一下兼容. 现在antigraviry 系列有app/agy cli和gemini cli, 能识别到agy 和gemini cli 的目录存在,但是却没能解析它们的session

Outcome: read Gemini's current session logs and Antigravity app/agy conversation stores
through the existing read-only adapters, including targeted reads and canonical projections.
Pre-code judgment: preserve native inputs and existing source IDs; keep format replay and root
discovery in source-adapters and history semantics in canonical; use sanitized old/new fixtures
and the stable build, test, governance and artifact gates. No surface redesign is required.

Confirmed gaps: Gemini matches only JSON although the producer now writes JSONL upserts,
metadata/checkpoint updates, rewinds and message patches. Antigravity discovery omits
`~/.gemini/antigravity-cli` and `~/.gemini/antigravity-ide`. Gemini project markers and registry
remain necessary for directory attribution. The available host has no native agy store or
Gemini chat files, so installed-version reproduction remains unverified.

Owner refinement (verbatim):
> 不重要,你按latest版本来就行,gemini cli已经基本上退役了 只是作为前向兼容; agy cli是当前的主要目标.  我授权你安装,但是我没有可供使用的cli账户,你可以先理解那个工具,  已有的antigravity app 兼容不要乱操作就行

Prioritize the current official agy release. Installation and offline format investigation are
authorized; authenticated session generation is unavailable. Preserve app decoding behavior.

Owner delivery authorization (verbatim):
> commit and push

Implemented: discover present `antigravity-cli` and `antigravity-ide` stores alongside the app,
using its unchanged SQLite/protobuf decoder; replay Gemini JSON/JSONL with native message
updates, copy precedence, child relations, call usage and malformed-record diagnostics.
The official agy 1.5.20 binary was installed with SHA-512 verification and its embedded
protobuf descriptors checked against the decoder. Details and pinned references are in the
[storage investigation](docs/research/2026-12-01-google-cli-storage.md).

Focused evidence: app/agy/IDE coexistence preserves the app's canonical rows and totals.
The built CLI can search, read and trace the synthetic agy session (3 messages, 170 tokens),
with no projection issues and unchanged source files. Gemini reads 4 sessions with 3 real
user turns and 159 tokens, including 7 tokens on an assistant-only session; full-ID reads
retain the delegated child. This is offline fixture verification, not authenticated capture.

Verification (2026-12-01, runtime 0.9.3): `pnpm run build:lite`, `pnpm test`
(981 package tests plus 4 catalog tests and dependency boundaries), `pnpm run verify:governance`,
`pnpm run verify:lite-artifact -- --skip-build` (standalone and local npm install),
`pnpm run mock-data:validate` (234 files), and `git diff --check` passed. The registered-source
fixture matrix and focused Google CLI runtime checks report zero projection issues.

Owner follow-up authorization (verbatim, 2026-12-01):
> OK，那你把相关问题修一下然后 commit and push吧，我打算发一个新的小版本

Post-review fixes (2026-12-01):
- Antigravity: deduplicate overlapping conversation SQLite DBs sharing a `cascade_id` across
  sibling stores (preferring newer conversation activity and emitting an `info`
  `antigravity_duplicate_conversation_db` diagnostic); pass `pathExists` through
  `getSupplementalSourceRoots`; keep explicit `--source-root` overrides on a specific native
  `~/.gemini/antigravity*` store isolated from sibling stores; strip trailing slashes in
  `deriveOfficialAntigravityHome`.
- Gemini: fold `tokens.tool` into non-cached input tokens (avoiding `thoughts` double-billing),
  clamp `cached > input` and negative `tool` counts to `0` with `gemini_invalid_token_usage`,
  skip empty `{ text: "" }` parts, propagate patched `toolCalls[].status`, trim `GEMINI_CLI_HOME`,
  prioritize metadata headers over `id` upserts, and build Gemini session seeds directly so
  system-only sessions and `$patch.orderIds` record ordering are retained.
- Populated `CHANGELOG.md` `## [Unreleased]` for the upcoming patch/minor release.
- Re-verified (2026-12-01, runtime 0.9.3): `pnpm run build:lite`, `pnpm test` (986 package tests
  plus 4 catalog tests and dependency boundaries), `pnpm run verify:governance`,
  `pnpm run verify:lite-artifact -- --skip-build` (standalone and local npm install),
  `pnpm run mock-data:validate` (234 files), `pnpm run release:prepare -- 0.9.4 --check-only`,
  and `git diff --check` passed.

## Current work — 2026-11-29 Rule-based usage multipliers and built-in platform/model quota rules

Status: **implemented and verified on `main`** (ready for `0.9.3` release).

Owner decisions (verbatim, 2026-11-29):
> 我刚刚得知一个特别的差异：有些agent工具在subagent下的开销有独特倍率，比如antigravity的所有subagent和自定义agent 都是4倍额度开销，现在的统计支持这种差异处理吗？我看现在支持模型倍率计算
>
> 思考一下现在的倍率设置方式，再想想新的倍率设置应该怎么调整？我觉得现在的倍率设置有点复杂了，不是很容易理解
>
> 方案1；选项B；另外，codex的gpt-6.1 sol 的cache read 计价倍率 是1.5 gpt-6-astra和gpt-6.2-*的cache read 计价倍率是2
>
> (Visual direction approved) 方案 A：TUI 上下双区（上区逐条开关/改倍率，下区模型默认单列总倍率、按 x 展开 5 个分项列）
>
> (Follow-up visual refinement approved) 方案 1：拆成 `Base×` + `Avg×` 两列 + 规则后标命中占比（如 `antigravity-agent-4x 33%`），并修复 `×2x` 符号重复
>
> (Follow-up TUI dashboard refinement approved) 四象限重排为 `source | project` / `day | model` 并按 `source → project → day → model → source` 左右切换；`Bar` 标明并可切换 `Adj$` / `Tok`（`o` 排序联动 + `M` 手动切换），按有效倍率 ≠ 1 的 token 分项独立着色；强化统计面板 `o` 排序常显与列头 `▼` 标记

Implemented slices:
1. **Domain & Antigravity execution-role attribution**:
   - `packages/domain/src/{index,parsed-session,usage-pricing}.ts`: added `SessionExecutionRole` (`"main" | "subagent" | "custom_agent"`), optional `execution_role` and `agent_name` on `ParsedSessionMetadata` / `SessionProjection`, `rule_adjusted_cost_usd` / `rule_adjusted_tokens` on `UsageCostBreakdown`, and `cchistory-lite-pricing/v2` rule contracts (`PricingRule`, `PricingRuleMatch`, `TokenPartMultipliers`, `EffectivePricingRuleSummary`, `ModelMatchedRuleSummary`, `use_builtin_rules`, `applied_rules`, `matched_rule_details`).
   - `packages/source-adapters/src/platforms/antigravity/sqlite.ts` & `packages/source-adapters/src/core/{conversation-seeds,parser,probe}.ts` & `packages/canonical/src/session-interpreter.ts`: extracted Antigravity `trajectory_metadata_blob` (`parent_conversation_id` field 5, `nesting_depth` field 17, `subagent_spec` field 8, `agent_script` field 4, `static_config` field 10.1/10.18) and `conversation_summaries` (`agent_name`, `nesting_depth`) into `execution_role` and `agent_name` so subagents and top-level custom agents resolve reliably even without their parent session in scope.
2. **Canonical rule engine & built-in defaults**:
   - `packages/canonical/src/usage-pricing-rules.ts`: single owner for `BUILTIN_PRICING_RULES` (`builtin:antigravity-agent-4x`, `builtin:codex-gpt-6.1-sol-cache-read`, `builtin:codex-gpt-6-cache-read`), conditional matching (`source`, `role`, `model`, `agent`), multiplicative composition with optional `"mode": "override"`, in-place ID overrides, shorthand scope parsing, and rule formatting.
   - `packages/canonical/src/{usage,usage-pricing,usage-pricing-config,usage-breakdown,usage-call-evaluation,usage-diagnostics,query}.ts`: attached `source_platform`, `execution_role`, and `agent_name` to every `UsageAggregationRow` so `stats`, rollups, matrix, hourly profile, diagnostics, `trace`, and SQL `calls` share one pricing path; accumulated per-component `rule_adjusted_cost_usd` and `rule_adjusted_tokens` (effective factor `≠ 1`) and per-model `matched_rule_details` (`matched_call_count` + list-cost `cost_share`); added compact `cchistory-lite-pricing/v2` export with full `v1` input compatibility.
3. **CLI & TUI surfaces (Direction A + `Base×`/`Avg×` + Quad/Bar/Sort refinements) + docs**:
   - `apps/lite-cli/src/{index,stats-command,stats-render,json-v2,agent-contract}.ts`: added `--no-builtin-rules` (`stats`, `trace`, `tui`), scoped `--multiplier` (`<source>:<role>=<factor>`, `<rule-id>=<factor>`), concise `- Pricing rules:` summary line in `stats`, and readable `Rules` + `Base×` / `Avg×` / `Matched Rules` (with cost share %) tables in `--explain-pricing`.
   - `apps/lite-tui/src/{index,input,model,render,stats-query,stats-state,stats-render,stats-visuals}.ts`: redesigned `m:Calibrate` into a two-pane `Rules` + `Models` view (`Base×`, blended `Avg×`, per-rule cost shares, `x` expands 5 parts, `E` exports `v2` JSON); rearranged the 2×2 quad layout to `source | project` / `day | model` with matching `←/→/Tab/1-4` order; added `Bar(Adj$)`/`Bar(Tok)` toggle (`M` manual + `o` sort auto-sync) with two-color stacked 1× vs rule-adjusted bars; made `o` sort always visible in the stats header, column `▼` markers, status bar, and `?` help; added `--no-builtin-rules`.
   - Updated `docs/guide/pricing.example.json`, `docs/guide/lite.md`, and `docs/contracts/empirical-constants.md`.

## Previous work — 2026-11-25 Read-only agent inventory & multi-host project Git metadata

Status: **implemented, verified, and merged into `main`** (from `feat/agent-inventory-and-project-git-meta` onto `v0.9.0` / `45f1d54`; ready for `0.9.1` release).

Owner decisions (2026-11-25):
- Release `v0.9.0` cut via GitHub Actions first, then feature branch cut from `v0.9.0`.
- Whole-machine `inventory` default with real path variants (including `~/.gemini/antigravity/mcp_config.json`, `~/.config/opencode/opencode.json[c]`), optional `--dir <path>` and repeatable `--agent <tool>`, and `--no-activity` fast mode.
- Per-tool independent native pre-launch startup resolvers + thin shared shell (`files_read`, redacted `mcp_servers` + 30-day activity correlation, diagnostics, `--envelope`) instead of flattening tools into one lowest-common-denominator schema. Deep native resolvers cover Claude Code, Codex, Google Antigravity, OpenCode, and DeepSeek Harness; other registered adapters report explicit `resolution_tier: "basic" | "unsupported"`.
- Shared read-only v1 JSON envelope (`--envelope --host-id <name>`, `delta: null`, `stale_after_seconds: 86400`) supported on `inventory` (`domain: "ai_agents"`), `ls projects` (`domain: "projects"`), and `merge-projects` (`domain: "projects"`).

Implemented slices:

1. **Slice A — Read-only AI Agent / MCP / extension config inventory + per-tool native pre-launch startup resolvers**:
   - `packages/domain/src/{agent-inventory.ts,agent-startup.ts}`: pure contracts for `AgentInventoryReport` (`cchistory-lite-inventory/v1`), `ReadOnlyEnvelopeV1`, and the native discriminated union `AgentStartupContext` + thin shared shell `AgentStartupResolution`.
   - `packages/source-adapters/src/inventory/{toml.ts,redaction.ts,config-io.ts,agent-config-reader.ts}` & `packages/source-adapters/src/inventory/startup/{shared,claude-code,claude-code-helpers,codex,antigravity,antigravity-helpers,opencode,deepseek-harness,index}.ts`: zero-dependency TOML/JSONC/frontmatter/Cordis-YAML readers, strict URL/command/env/header redaction, `.credentials.yaml` never-read guard, and deep native startup resolution for the 5 core tools plus honest `basic`/`unsupported` reporting for other adapters.
   - `packages/canonical/src/session-interpreter.ts` & `packages/canonical/src/agent-inventory.ts`: lightweight per-session `tool_usage_summary` across all 21 adapters, configurable-window (`--since 30d` default) per-client MCP correlation with static inventory counts invariant to `--agent` selection, unused server highlighting, and v1 envelope assembly.
   - `packages/live-runtime/src/inventory-and-git.ts` & `apps/lite-cli/src/{inventory-command.ts,startup-render.ts}`: unified `cchistory-lite inventory` entrypoint, repeatable `--agent`, `--envelope --host-id <name>`, `--no-activity`, and native per-tool human rendering.
2. **Slice B — Opt-in project Git metadata & pure cross-host reconciliation**:
   - `packages/domain/src/project-git.ts`: pure `canonicalizeGitRemote` (`host/owner/repo`, lowercase, `.git`/credentials/query/standard ports stripped, custom ports preserved idempotently) and `ProjectGitMetadata` / `MergedProjectsReport` (`cchistory-lite-merged-projects/v1`) contracts.
   - `packages/source-adapters/src/core/git-project.ts` & `packages/live-runtime/src/inventory-and-git.ts`: opt-in `inspectLocalProjectGitMetadata` (offline-only, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, 1500ms timeout, concurrency-4 pool via `attachProjectGitMetadata`) for `ls projects --with-git`.
   - `packages/canonical/src/project-merge.ts` & `apps/lite-cli/src/project-git-command.ts`: pure zero-I/O `mergeHostProjectSnapshots` reconciling by canonical `repo_remote` or normalized `directory_fallback` (`merge-projects <file1.json> <file2.json> [...]`), accepting `cchistory-lite/v2`, canonical, or v1 envelope JSON snapshots.
3. **Contracts, Schemas, Fixtures & Docs**:
   - Updated `apps/lite-cli/src/{index.ts,json-v2.ts,agent-contract.ts,help.ts}`, `schemas/{cchistory-lite-v2,cchistory-lite-agent-v1,cchistory-lite-inventory-v1,cchistory-lite-merged-projects-v1,cchistory-lite-envelope-v1}.schema.json`, `docs/guide/{lite,for-agents}.md`, `skills/using-cchistory-lite/SKILL.md`, `ARCHITECTURE.md`, `CHANGELOG.md`, and sanitized fixtures under `mock_data/fixtures/agent-inventory/`.

Verification (2026-11-25, runtime 0.9.0):
- `pnpm run build:lite` passed across all 6 workspace packages.
- `pnpm test` passed **954 package tests** (`@cchistory/domain` 106, `@cchistory/canonical` 190, `@cchistory/source-adapters` 330, `@cchistory/live-runtime` 142, `@cchistory/lite-cli` 85, `@cchistory/lite-tui` 101), 4 catalog tests, and `verify-lite-boundaries.mjs` with zero projection issues.
- `pnpm run verify:governance` passed (14 JS tests, 5 Python tests, 5 architecture rules across 188 rule-file matches, `check_docs.py`: 38 docs / 21 adapters / 32 advisories — zero new monolith advisories).
- `pnpm run mock-data:validate` passed across 224 sanitized fixture files; `verify:lite-artifact -- --skip-build` passed (standalone tarball and local npm install); `git diff --check` passed.
- Independent black-box subagent evaluation + closed-loop re-verification confirmed all P0/P1/P2 CLI UX issues resolved (`--agent` cwd default and focused rendering, invariant static MCP counts, DeepSeek Cordis YAML MCP parity, `ls projects --envelope` non-truncating export, `merge-projects` duplicate `host_id` rejection, `git_not_collected`/`behind`/`no_upstream` states, macOS `/private/tmp` scope normalization, v1 error envelopes, and zero secret leakage).

## Current work — 2026-11-23 Source compatibility expansion

Status: source inventory, pinned-reference investigation and Ask ChatGPT research complete.
DeepSeek Harness, Hermes Agent, Pi and Oh My Pi (new sources) plus OpenCode SQLite
compatibility (existing stable source) are implemented and verified. The first
new-source batch is complete; step 3+ candidates (Cline, Mistral Vibe, Goose,
Crush, Cherry Studio, OpenCodeReview, Warp/Oz, Hindsight) remain proposed. The
registered source count is 21.

Owner request (verbatim):
> 知名度	可信度	数据源5	高	OpenCode、Claude Code、Codex CLI、Cursor IDE、Google Antigravity5	中	OpenClaw、Hermes Agent、Gemini CLI、DeepSeek Harness4	高	Pi、Kilo、Warp / Oz、Cline、Mistral Vibe4	中	GitHub Copilot CLI、Oh My Pi、Qwen Code、Crush、Goose、Cherry Studio、Hindsight、OpenCodeReview
>
> 这是我让其他agent做的调研，加一下到计划里吧，看看怎么去做适配兼容新的数据源。另外，你可以根据别人已经做的工作去做一些adapter适配，比如：[https://github.com/junhoyeo/tokscale](https://github.com/junhoyeo/tokscale) ， 需要调研就ask chatgpt

Owner scope revision (verbatim, 2026-11-23):
> 去除qwen code/ copilot cli /kilo cli/kilo ide

The inventory and delivery sequence below apply this revision. Kilo's IDE and CLI profiles
were counted as one candidate product in the original inventory.

Owner follow-up (verbatim, 2026-11-23):
> 增加deepseek harness

DeepSeek Harness joins the first new-source batch alongside Pi, Oh My Pi and Hermes.

Owner delivery authorization (verbatim, 2026-11-23):
> commit and push

Outcome: recover useful native conversation evidence across the requested tools, with usage
and diagnostics at the granularity each producer actually records. Retain the owner's source
ratings as research inputs; qualify Lite support through versioned native formats and fixtures.

### Inventory from the supplied research

| Visibility | Source confidence | Registered sources to audit | New candidates |
| --- | --- | --- | --- |
| 5 | High | OpenCode, Claude Code, Codex CLI, Cursor IDE, Google Antigravity | — |
| 5 | Medium | OpenClaw, Gemini CLI | Hermes Agent, DeepSeek Harness |
| 4 | High | — | Pi, Warp / Oz, Cline, Mistral Vibe |
| 4 | Medium | — | Oh My Pi, Crush, Goose, Cherry Studio, Hindsight, OpenCodeReview |

The current scope covers 19 named products: 7 registered sources and 12 new candidates.
Format profiles may need separate identities after producer inspection; final adapter counts
follow those decisions. The [source compatibility report](docs/research/2026-11-23-source-compatibility.md)
records the current matchers, all 12 candidates, upstream parser paths, sharing opportunities,
acquisition boundaries and remaining producer-schema checks. The inspected Tokscale revision
is `b265e836c58f085f50a836525aa60b8d45bd8d57` (4.23.1, MIT).

Pre-code judgment:

- Executor: preserve zero-store, native-source read-only access, compatible projections and
  explicit usage granularity. Research, planning and native adapter work follow the owner's
  request; sync, credentials, third-party history ledgers and acquisition services remain
  separate product decisions.
- Collaborator: improve coverage of the owner's requested tools through small useful deliveries.
  Compare existing-source repairs with new-source work; prioritize a reproducible missing-history
  journey and available versioned fixtures over raw adapter count.
- Architect: keep source/root/schema profiles and shared format readers in `source-adapters`;
  keep history interpretation and usage reconciliation in `canonical`. New adapters start at
  `experimental`; existing stable adapters retain their compatibility and projection gates.

### Delivery sequence

| Step | Sources and work | Completion condition |
| --- | --- | --- |
| 0 — Inventory and reference research (complete) | Map the supplied shortlist to local coverage, apply the revised 19-product scope, inspect pinned Tokscale parsers and use Ask ChatGPT for the expansion judgment. | Source-specific evidence, unresolved producer checks and priorities are recorded here and in the research report. |
| 1 — Existing compatibility | Audit all 7 registered sources. Start with OpenCode SQLite versus legacy JSON and OpenClaw SQLite versus session JSONL; qualify schema versions, overlap and root variants. Track Codex compressed copies with the bounded-compression slice. | Each selected repair has producer-format evidence, sanitized old/new fixtures, preserved identities/totals and zero projection issues through real Lite entrypoints. |
| 2 — First new sources | Pi and Oh My Pi through a shared, source-profiled JSONL reader; Hermes through its native session/message/profile DB schemas; DeepSeek Harness through versioned plain/zstd JSONL session events. Implement one independently verifiable source slice at a time. | Useful conversation search/read works where the native source carries it; real user turns, tools, delegation and available usage are qualified separately. Hermes aggregate counters retain their session/model scope. DeepSeek covers fork/seed boundaries, independent compaction calls and compressed/plain copy identity, with encoded/decoded/record/allocation bounds and Node 22 artifact checks. |
| 3 — Task logs | Cline through its native UI messages and API conversation history, with explicit producer-version and IDE/CLI format profiles. | Paired task files reconcile by native identity; real submissions, tools, cache semantics and available usage have independent expected results. |
| 4 — Additional native formats | Mistral Vibe, Goose, Crush, Cherry Studio and OpenCodeReview. Reorder ready sources by actual user demand and available producer evidence. | Conversation evidence and aggregate cost/usage have independent expected results. |
| 5 — Native acquisition research | Start Warp Local's read-only SQLite schema investigation during step 1, using the reported `agent_conversations`/`ai_queries` evidence; qualify assistant bodies and request links. Treat Oz cloud history and Hindsight service telemetry as separate acquisition questions. | A supported native acquisition path and provenance are established, or a separate product proposal specifies the requested API/export acquisition outcome and its costs. Complete Warp conversation evidence can move its implementation into step 3. |

The strongest quicker alternative is normalized usage-export compatibility with Tokscale.
That would prioritize aggregate usage across more tools and introduce an acquisition/provenance
contract. Native conversation recovery remains this plan's selected outcome. Actual installed
tools, a reproducible coverage failure, or ready producer fixtures can change the order above.

### Per-source implementation and acceptance

- Pin producer/reference versions and record root overrides, file/DB schemas, request/message
  identities, timestamps, model/provider fields, cache/reasoning semantics and known gaps.
  Distinguish conversation, tool, delegation, call/turn/session usage, and native cost coverage.
- Reuse root/schema knowledge and focused format helpers from prior work, with MIT attribution
  for copied or substantially translated code. Keep source identities independent when syntax
  is shared. Build fresh sanitized fixtures and independently specified expected projections.
- Register the adapter/root/tier, parser dispatch and domain/schema/catalog metadata as needed;
  include it in the fixture and projection matrix, source documentation, shipped skill and
  agent contract wherever they enumerate sources. The existing generic CLI/TUI views consume
  the canonical results; visual/interaction redesign follows the repository's approval gate.
- Verify missing/empty/corrupt inputs, unsupported versions, overlapping copies, appends/WAL,
  duplicate titles, interleaved and turn-less sessions, model switches and delegated children.
  Preserve diagnostics and evidence; aggregate-only rows retain their actual scope and real
  user-turn counts continue to come from native submissions.
- Exercise built CLI search/show, SQL and shell reads and usage/trace where supported. Require
  zero projection issues across every registered fixture source and run `build:lite`, `pnpm test`,
  `verify:governance`, `verify:lite-artifact`, fixture validation and `git diff --check` for each
  completed implementation slice. Stable promotion records real-world producer-version evidence
  through the existing stable-adapter validation process.

Planning and pre-commit verification (2026-11-23, runtime 0.8.3): `build:lite`, `pnpm test`
(883 package tests, 4 catalog tests and dependency boundaries), `verify:governance` (14 JS
tests, 5 Python tests, 5 architecture rules across 154 matches, and 38 docs / 17 adapters),
and `verify:lite-artifact -- --skip-build` passed. Artifact verification used the fresh build
and a temporary npm cache. `git diff --check` passed. New adapter implementation, publication
and the existing owner-owned U1 acceptance have their own completion records.

### Delivery record — DeepSeek Harness (2026-11-23)

Status: implemented and verified; committed in `b41fe2b`.

Implemented slice:

- `packages/source-adapters/src/platforms/deepseek-harness.ts` selects the highest
  `session[.vN].jsonl[.zstd]` generation per session directory and registers the
  experimental `deepseek_harness` source (default roots `$DSH_HOME/sessions` and
  `~/.dsh/sessions`). `deepseek-harness/reader.ts` decodes concatenated Zstandard
  frames in-process with an explicit truncated-tail recovery diagnostic and refuses
  older physical versions instead of guessing. `deepseek-harness/runtime.ts` maps
  `user/message` (real prompts versus injected harness context), `assistant/message`
  text/reasoning and per-call usage, `tool/call`, `tool/result` (native `isError`),
  `session/title`, `request/context`, `request/header`, `model/selection`,
  `working-directory/change`, `compaction/summary` usage, and `subagent/catalog`
  delegation. Tagged fork-seed prefixes are reported and omitted so parent history
  is not projected twice.
- Registration and discovery: `platforms/types.ts`, `domain/index.ts`,
  `platforms/registry.ts`, `core/discovery.ts` (format profile and slot),
  `core/source-identity.ts`, and an optional `env` resolution option so adapter
  home overrides stay testable in `ResolveLiteSourcesOptions` and
  `DefaultSourceResolutionOptions`.
- Evidence: sanitized parent/child sessions under
  `mock_data/.deepseek-harness/sessions`, one `scenarios.json` entry, the mock-data
  layout allowance, eight adapter tests (registration, discovery, generation
  selection, plain and compressed parity, truncated frame recovery, malformed and
  unsupported input, fork seeds), the live-runtime fixture matrix, and the
  README/CHANGELOG documentation.

Verification (2026-11-23, runtime 0.8.3): `pnpm run build:lite` passed. `pnpm test`
passed **892 package tests** (`@cchistory/domain` 103, `@cchistory/canonical` 184,
`@cchistory/source-adapters` 291, `@cchistory/live-runtime` 134, `@cchistory/lite-cli`
79, `@cchistory/lite-tui` 101), 4 catalog tests, and dependency boundaries.
`verify:governance` passed (14 JS tests, 5 Python tests, 5 architecture rules across
157 matches, 38 docs / 18 adapters). `mock-data:validate` passed across 200 files.
`verify:lite-artifact` passed against the rebuilt standalone tarball and the local npm installation. The live probe also read the
current host's real `$DSH_HOME/sessions` logs end to end: three sessions, per-call
cache and cost diagnostics, `trace` call waterfall with a delegated child, and SQL
`calls` rows agreeing with `stats`.

Projection/coverage limits: current v4 only; fork-seed inherited prefixes are
intentionally not re-projected; image/file attachment content is not projected as
text; the offline price catalog does not yet list the harness-local model ids, so
those calls stay unpriced.

### Delivery record — OpenCode SQLite compatibility (2026-11-23)

Status: implemented and verified; committed in `fc914c2` (review corrections follow in the next commit).

Implemented slice:

- `packages/source-adapters/src/platforms/opencode/sqlite.ts` reads two native SQLite
  generations read-only: the 1.2-era `session`/`message`/`part` store and the current
  `session_v2`/`session_message`/`session_part` store. Message and part rows are
  projected into the adapter's generic records (text, reasoning, tool call/result with
  native error status, message usage and model), while session metadata, title,
  directory and `parent_id` delegation come from the session table.
- `platforms/opencode.ts` discovers the SQLite store beside the legacy JSON tree
  (`~/.local/share/opencode`, plus `$XDG_DATA_HOME/opencode`), declares hybrid
  targeting, and keeps a migrated SQLite store authoritative so leftover JSON copies
  are not projected twice. `core/probe.ts` treats `opencode.db` as a path-backed
  container; `core/parser.ts` dispatches its seeds; `core/discovery.ts` records the
  combined format profile. The legacy JSON parser and its companion evidence remain
  unchanged for users who have not migrated.
- Evidence: `mock_data/fixtures/opencode-sqlite/v1.sql` and `v2.sql`, one scenario,
  five adapter tests (v1 projection, v2 parts/usage/errors, targeted reads, mixed
  install preference, unknown schema refusal), and a live-runtime SQLite projection
  test asserting zero projection issues, turn/usage parity and trace granularity.

Verification (2026-11-23, runtime 0.8.3): `pnpm run build:lite` passed. The `pnpm test`
body (`pnpm run verify:lite`) passed **909 package tests** (`@cchistory/domain` 103,
`@cchistory/canonical` 184, `@cchistory/source-adapters` 304,
`@cchistory/live-runtime` 138, `@cchistory/lite-cli` 79,
`@cchistory/lite-tui` 101), 4 catalog tests and dependency boundaries.
`verify:governance` passed (14 JS tests, 5 Python tests, 5 architecture rules across
158 matches, 38 docs / 18 adapters, 29 advisories). `mock-data:validate` passed
across 204 files; `verify:lite-artifact` passed for the standalone tarball and local
npm installation. `git diff --check` passed.

Projection/coverage limits: SQLite rows without a parseable `data` payload are
reported per column family; reasoning parts share the generic text path, so they are
retained as assistant text rather than a separate collapsed channel; v2 `session_part`
rows are preferred over inline `content` when both exist and inline content is used
only when no part rows are stored.

Review correction (2026-11-24): an independent review requested changes on six
boundaries. The slice now detects pre-split v2 stores (`session_message` first,
metadata in `session`, missing `seq` falls back to time/id ordering), opens one
read transaction for admission and retrieval, filters targeted sessions before
loading messages (and includes direct children for a parent target), keeps
compaction tokens out of assistant reply accounting while retaining the summary
as collapsed evidence, preserves system/synthetic/skill/shell and unknown-part
evidence with diagnostics instead of silently dropping it, labels file parts from
`filename`/`mime` rather than a data URL, and reads the SQLite store before
suppressing only the legacy JSON sessions whose native id it actually covers
(empty or partial stores leave JSON history readable). The stable validation
manifest records the SQL fixtures and the new scenario; v1, pre-split, compaction
and identity-precedence cases have adapter and live-runtime coverage.

### Delivery record — Hermes Agent (2026-11-24)

Status: implemented and verified; committed in `fc914c2` with review corrections and regression coverage in the next commit.

Implemented slice:

- `packages/source-adapters/src/platforms/hermes.ts` registers the experimental
  `hermes` source: `$HERMES_HOME/state.db`, `~/.hermes`, and Windows app-data
  roots, with named profile stores under `profiles/<name>/state.db` reached by
  the directory walk.
- `packages/source-adapters/src/platforms/hermes/sqlite.ts` reads the store
  read-only in one transaction with budgeted queries. It selects optional
  columns by `PRAGMA table_info` (older stores without `title`/`model_config`/
  usage tables still project), reads only `active = 1` transcript rows, skips
  `display_kind = 'hidden'`, decodes the reserved `\x00json:` structured
  content prefix, and pairs OpenAI-style `tool_calls` with `role = tool` rows.
- `packages/source-adapters/src/platforms/hermes/runtime.ts` keeps message
  semantics: user prompts, assistant text, collapsed reasoning channels
  (`reasoning`/`reasoning_content`), tool calls/results, shell evidence, and
  per-model session usage (Hermes never records per-call usage). `model_config`
  lineage markers distinguish delegated children (`_delegate_from`, linked as
  delegated work) from branch/compression continuations (`_branched_from` /
  `_reset_from`, kept top-level with an info diagnostic).
- Evidence: `mock_data/fixtures/hermes/state.sql`, one scenario, seven adapter
  tests (registration/discovery, profile stores, full projection, targeted
  reads, older schema, unknown schema), the live-runtime fixture matrix and a
  family/usage test (delegated child hidden from the top level, compression
  continuation visible, 3,828 session tokens).

Verification (2026-11-24, runtime 0.8.3): `pnpm run build:lite` passed. The
`pnpm test` body (`pnpm run verify:lite`) passed **925 package tests** (domain 103,
canonical 184, source-adapters 316, live-runtime 142, lite-cli 79, lite-tui 101),
4 catalog tests and dependency boundaries. `verify:governance` passed (14 JS
tests, 5 Python tests, 5 architecture rules across 165 matches, 38 docs / 21
adapters, 31 advisories). `mock-data:validate` passed across 208 files;
`verify:lite-artifact` passed for the standalone tarball and local npm
installation; `git diff --check` passed. CLI smoke reads produced the OpenCode
v2 session (1,768 tokens) and both top-level Hermes sessions with correct
projects and models.

Review correction (2026-11-24): an independent review requested changes on
session usage and visibility boundaries. The reader now opens one read
transaction, requires the core `messages` columns, includes direct children for
a parent target, resolves usage per model as independent session events
(`independent_usage_event_id`) so a final tool-only turn no longer drops the
whole session's tokens and every model keeps its rollup, excludes Hermes'
`reasoning_tokens` from the total (it is a subset of output), treats
`_compressed_summary` and known synthetic user rows plus display-only
`failed_turn`/notification rows as collapsed evidence instead of user turns,
keeps `finish_reason` as `stop_reason`, returns the raw stored text when a
structured content marker is malformed, and reads `%LOCALAPPDATA%/hermes` on
Windows instead of Roaming. Regression coverage includes a tool-only final
turn, a parent-target read with delegated and compression children, a
compressed-summary row, a display-only row, a Windows discovery path and the
per-model rollup.

Projection/coverage limits: only live (`active = 1`) transcript rows are
projected, so compaction-archived and rewound rows stay as native evidence;
hidden (`hidden = 1`) bot/cron sessions are omitted while archived sessions stay
readable; usage carries session/model granularity (aggregate events have no turn
identity, so trace reports `session`); tool results carry no native error flag,
so `is_error` is not invented.

### Delivery record — Pi and Oh My Pi (2026-11-24)

Status: implemented and verified; committed in `9953111` with review corrections in the next commit.

Implemented slice:

- `packages/source-adapters/src/platforms/pi.ts` and `oh-my-pi.ts` register the
  experimental `pi` and `oh_my_pi` sources. Roots: `~/.pi/agent/sessions`
  (`PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` overrides) and
  `~/.omp/agent/sessions` (`PI_CONFIG_DIR` / `PI_CODING_AGENT_DIR` overrides)
  plus `profiles/*/agent/sessions`. A marker-less `PI_CODING_AGENT_DIR` is
  accepted only by the product whose default root exists and the other
  product's root does not; a dual install requires explicit selection.
- `platforms/pi-family/reader.ts` parses the shared JSONL format: optional
  fixed-width title slot, session header (v1/v2/v3), tree entries
  (`id`/`parentId`), active-branch reconstruction from the active leaf (`activeLeafId` when present, otherwise the last entry), title
  precedence, malformed/truncated-tail diagnostics and parent-session path
  resolution.
- `platforms/pi-family/runtime.ts` keeps message semantics: user/assistant text,
  collapsed `thinking`, `toolCall`/`toolResult` with `isError`, model changes,
  independent per-call assistant usage, independent compaction/branch-summary
  and `usage`/`model_usage` records, OMP `reset_boundary` evidence, and lineage:
  `taskPromptCacheKey` children are delegated work, ordinary forks keep their
  `parentSession` as top-level lineage.
- Evidence: Pi fixture with a model change, compaction, tool loop and an
  abandoned branch; OMP fixtures with title slot, `title_change`, `model_usage`,
  `reset_boundary`, a task child and an ordinary fork; one scenario; nine
  adapter tests (registration, profile discovery, active-branch projection,
  OMP semantics, v1 linear/truncated tail, targeting, activeLeafId, inherited
  fork, read budget) and live-runtime coverage
  (matrix participation, call-granularity trace, task/fork visibility, usage
  totals).

Verification (2026-11-24, runtime 0.8.3): the final `pnpm run verify:lite`
passed **925 package tests**, 4 catalog tests and dependency boundaries;
`verify:governance` passed (165 architecture matches, 38 docs / 21 adapters,
32 advisories); `mock-data:validate` passed across 208 files;
`verify:lite-artifact` passed; `git diff --check` passed. Pi and OMP fixture
snapshots report zero projection issues; Pi usage stays call-granular
(4,466 tokens including native inactive-branch usage) and OMP keeps its task child hidden with 1,794 total tokens
including the ordinary fork.

Projection/coverage limits: abandoned branches and non-active entries remain in
the file as raw evidence and contribute usage-only records, but their text is not
projected; `thinking` blocks are collapsed reasoning evidence; image content is
not projected as text; Pi v1 files have no tree, so their file order is the
active order. Inherited fork prefixes are resolved only when `parentSession`
names a readable `.jsonl` path inside the selected source roots (id-shaped
references stay duplicated and are reported by the source's raw evidence); a
file above the read budget keeps only its header (including behind Oh My Pi's
line-1 title slot) with a diagnostic instead of being streamed. Named OMP
profiles are discovered under `<config-root>/profiles/*/agent/sessions` beside
the default agent directory.

### Node 22 & multi-adapter review fixes (2026-11-24)

An independent code and runtime audit on Node v22.23.5 surfaced nine defects
across the remote DeepSeek Harness adapter commits (`b41fe2b`–`b80da17`), now
fixed with regression coverage:

- **DeepSeek Harness**: Node 22's `zlib.createZstdDecompress()` stops silently
  after the first frame in concatenated `.jsonl.zstd` logs; `reader.ts` now
  walks RFC 8878 frame boundaries, decompresses each frame with
  `maxOutputLength`, charges expansion to `SourceReadBudget.admit()`, enforces
  a per-record byte cap, reports corrupt `.zstd` headers as
  `dsh_zstd_decode_failed`, and supports `cacheWriteTokens` in `domain`.
- **Hermes Agent & canonical `usage_scope`**: Node 22's `node:sqlite` truncates
  TEXT columns at leading `\x00` bytes, erasing `\x00json:` multimodal rows;
  `hermes/sqlite.ts` now selects `CAST(content AS BLOB) AS content`, handles
  id-less `messages` tables, surfaces malformed `tool_calls`, re-throws
  `SourceReadBudgetExceededError`, and includes `_delegate_from` descendants on
  targeted parent reads. `SessionUsageEvent.usage_scope` (`"call" | "session"`)
  now carries session-aggregate granularity explicitly through `canonical` so
  Hermes aggregates report `session` in `trace` and SQL `calls`, never trigger
  `>200K` per-call tier surcharges or fake per-call cache anomalies, and never
  downgrade turn-less per-call sessions (such as Codex delegated children).
- **OpenCode SQLite**: `generic/runtime.ts` and `opencode/sqlite.ts` now keep
  `model` and `stop_reason` on `usage_only` call records (fixing 100%
  `"unknown"` / `$0` pricing on SQLite installs), remove the stale
  `opencode_compaction_usage_not_attributed` diagnostic, re-throw budget errors,
  and split pure record formatting into `opencode/sqlite-records.ts`.
- **Pi & Oh My Pi**: custom `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`
  and `--source-root` paths now match `.jsonl` session files (while OMP
  `profiles/` stays scoped to `sessions/` subtrees); Pi v1 id-less entries track
  active lines by line number so usage is never double-counted; `headerOnlySeed`
  reads a bounded 64 KiB prefix to find OMP's line-2 session header;
  `dropInheritedPiForkPrefix` excludes delegated task children, restricts parent
  reads to `.jsonl` files inside the source's own roots under `SourceReadBudget`,
  and matches `(entry_id, timestamp)`; `nestedSessionParent` accepts millisecond
  and `Z` timestamps; `oh-my-pi.ts` no longer leaks global `process.env` /
  `os.homedir()` in `getSourceRoots`; and targeted OMP parent reads include
  delegated children via header prefix metadata.

Verification (2026-11-24, Node v22.23.5, runtime 0.8.3): `pnpm run build:lite`
passed; `pnpm test` (`verify:lite`) passed **931 package tests** (`@cchistory/domain`
104, `@cchistory/canonical` 185, `@cchistory/source-adapters` 320,
`@cchistory/live-runtime` 142, `@cchistory/lite-cli` 79, `@cchistory/lite-tui`
101), 4 catalog tests, and dependency boundaries; `pnpm run verify:governance`
passed (14 JS tests, 5 Python tests, 5 architecture rules across 166 matches,
38 docs / 21 adapters, 32 advisories); `pnpm run mock-data:validate` passed
across 208 files; `verify:lite-artifact -- --skip-build` passed (standalone
tarball and local npm install); `git diff --check` passed. Direct built-CLI
checks verified Hermes SQL `calls` (`granularity: "session"`,
`high_context_tier: false`, base-rate cost `0.41875` USD), OpenCode SQLite
`stats --by model` (`mock-opencode-v2`, 1,778 tokens), and targeted OMP `trace`
including the delegated task child.

## Previous work — 2026-11-21 Per-call usage telemetry, anomaly diagnostics, and `trace`

Status: Stage 1 (`c222f75`) and Stage 2 (`8a8073f`, finite SQL `calls`, TUI diagnostics/Trace,
date `Hit`, `Reas`, and fixed legend) are committed and present on local `origin/main`.
The changes shipped in release 0.8.3 (`3093c9e`).

Owner requests (verbatim):
> 我让远程的agent用了一下这个工具，让它去排查异常token开销，它感觉有点摩擦，因为只到了session级别，没有subagent或者每句话/每个工具调用的情况，它举了一个例子，可能某些工具调用的缓存命中是0,但是其他会话都是99%，结果综合下来变成了70%或者50%，就缺少了可观测性。它建议最省事的改进会是直接列出“哪条命令被反复查询、查了几次、持续多久、同期用了多少 token”，但我认为可以做得更好，你想想
>
> B，同意1/2/ codex/claude code/antigravity

Approved design & surface choices (2026-11-21):
- **Direction B (Canonical call-level telemetry + 4-layer progressive diagnostics)**: Stage 1 first (`codex`, `claude_code`, and `antigravity` prioritized for per-call telemetry; other adapters report honest `usage_granularity: "turn" | "session" | "unavailable"`); Stage 2 (TUI interactive waterfall & SQL `calls` table) deferred until after Stage 1 review.
- **A1 (CLI entrypoints)**: Dedicated `cchistory-lite trace <session_ref|turn_ref>` (`--include-subagents`, `--only-anomalies`, `--limit`, `--offset`, `--pricing`, `--tz`, `--json`) plus `stats` extended with `--session <ref>`, `--by family`, `--by tool`, `--by turn`, and `--anomalies`; `query` and `shell --json` add `diagnose` and `trace` operations.
- **A2 (Default `stats` diagnostic summary)**: Default `cchistory-lite stats` displays `Cache dist` (`≥90%` / `50–90%` / `<50%` with zero-hit call count), `Role split` (Main vs Subagents), and top-5 `Anomalies` when anomalies exist (`--anomalies` renders the full ranked table).

Pre-code judgment:
- Executor: preserve zero-store, read-only sources, offline pricing, `auditProjectionConsistency` (zero issues across all 17 adapters), compact JSON non-leakage (compact `show turn --json` emits masked `tool_summaries`, retaining raw `tool_calls` exclusion), and additive JSON schema compatibility.
- Collaborator: eliminate bimodal cache-average blind spots and multi-scan friction by surfacing cache-hit distribution, subagent role split, causal tool attribution (`preceding_tool_results` vs `emitted_tool_calls`), repeated command loops, and a 2-step `stats`/`diagnose` → `trace` workflow for both humans and remote agents.
- Architect: keep adapters at the parse boundary (native `is_error`, Codex exit codes, Claude Code compaction/message/sidecar metadata, Antigravity step timing & `covered_step_indices`); own all tool normalization, causal call-event building, thread-isolated continuity analysis, loop clustering, anomaly synthesis, and trace assembly inside pure `packages/canonical` modules (`tool-call-summary.ts`, `usage-call-evaluation.ts`, `usage-tool-patterns.ts`, `usage-anomalies.ts`, `usage-trace.ts`).

Scope & module ownership:
- `packages/domain/src/usage-trace.ts`, `packages/domain/src/index.ts`, `packages/domain/src/usage-pricing.ts`: pure contracts for `UsageGranularity`, `UsageToolSummary`, `CacheHitDistribution`, `UsageRoleSplit`, `UsageAnomaly`, `ToolPatternRow`, `ToolLoopCluster`, `FamilyUsageRow`, `UsageDiagnosticsReport`, `SessionTraceReport`, and additive per-call fields on `SessionUsageEvent` and `UsageSessionRollupMeta`.
- `packages/source-adapters/src/platforms/claude-code/runtime.ts`, `packages/source-adapters/src/core/parser.ts`, `packages/source-adapters/src/platforms/codex/runtime.ts`, `packages/source-adapters/src/platforms/antigravity/sqlite.ts`, `packages/source-adapters/src/platforms/generic/runtime.ts`: native tool error status, step/tool timing, Claude Code compaction boundaries, sidecar `agent_id`, and unique per-call `independent_usage_event_id`.
- `packages/canonical/src/tool-call-summary.ts`, `packages/canonical/src/session-interpreter.ts`, `packages/canonical/src/usage.ts`, `packages/canonical/src/usage-call-evaluation.ts`, `packages/canonical/src/usage-tool-patterns.ts`, `packages/canonical/src/usage-anomalies.ts`, `packages/canonical/src/usage-trace.ts`, `packages/canonical/src/usage-breakdown.ts`, `packages/canonical/src/usage-diagnostics.ts`: causal `SessionUsageEvent` construction (masked & capped at 16 tools/call), sidecar thread isolation, cache-hit distribution, role split, family rollups, normalized tool/command loop clustering, 6 typed anomalies, and single-session/turn call waterfall trace.
- `packages/live-runtime/src/index.ts`: exposes `getUsageDiagnostics`, `getSessionTrace`, `expandSessionFamilyIds`, and wires `listRelatedWork` into canonical usage analysis.
- `apps/lite-cli/src/trace-command.ts`, `apps/lite-cli/src/stats-diagnostics-render.ts`, `apps/lite-cli/src/stats-visuals.ts`, `apps/lite-cli/src/stats-command.ts`, `apps/lite-cli/src/stats-render.ts`, `apps/lite-cli/src/json-v2.ts`, `apps/lite-cli/src/query.ts`, `apps/lite-cli/src/shell.ts`, `apps/lite-cli/src/index.ts`, `apps/lite-cli/src/help.ts`, `apps/lite-cli/src/agent-contract.ts`: CLI `trace` command, `stats` diagnostic views, compact masked `tool_summaries`, `query`/`shell` `diagnose` & `trace`, JSON schemas (`schemas/`), `skills/using-cchistory-lite/SKILL.md`, and docs (`docs/guide/lite.md`, `docs/guide/for-agents.md`, `README.md`, `CHANGELOG.md`).

Verification (2026-11-21):
- `pnpm run build:lite` passed across all 6 workspace packages.
- `pnpm test` passed: 881 package tests (`@cchistory/domain` 103, `@cchistory/canonical` 184, `@cchistory/source-adapters` 283, `@cchistory/live-runtime` 132, `@cchistory/lite-cli` 79, `@cchistory/lite-tui` 100), 4 catalog-refresh tests, and `verify-lite-boundaries.mjs` (zero store/server leaks).
- `pnpm run verify:governance` passed: 14 JS governance tests, 5 Python doc-checker tests, `verify-architecture-boundaries.mjs` (5 rules across 152 matches), and `scripts/check_docs.py` (37 docs, 17 adapters, 0 errors, 27 advisories).
- `pnpm run verify:lite-artifact` passed (temporary npm cache) for both the standalone tarball and `npm pack` + local prefix install.
- `pnpm run mock-data:validate` passed across 198 fixture files; `git diff --check` passed.
- Direct built-binary fixture checks verified `stats` (`Cache dist`, `Role split`, top `Anomalies`), `stats --by family`, `stats --by tool`, `trace` on Claude Code (sidecar `subagent_key`, idle TTL miss, polling loop), Codex (prefix invalidation), and Antigravity SQLite (delegated child `[sub:...]` waterfall), plus `shell --json` `diagnose` + `trace`.

Stage 2 follow-up (2026-11-21) — finite SQL `calls` collection + TUI interactive `a:Anom` & `Trace` call waterfall:
- Owner approval: `1.同意 2.同意`, plus approved TUI visual/interaction choices:
  - **TUI-A1**: Dedicated `a:Anom` global diagnostics view (`g` cycles `Anomalies` / `Families` / `Tools & Loops`, with `Cache dist` + `Role split` strip and pinned 2-line inspector) + full-screen interactive `Trace` call waterfall (`f` anomalies-only, `u` subagent toggle, `←/→` narrow column paging, `O` open session conversation, pinned 2-line Selected Call Inspector with full causal `preceding_tools` + `emitted_tools`).
  - **TUI-A2**: `S:Sessions` preserves `Enter` to open the session conversation and adds `T` for call waterfall trace; `a:Anom` uses `Enter` for call waterfall trace and `O` to open the session conversation; browse mode (`overlay === "none"`) supports `T` to jump straight into `Trace` (`Esc` returns cleanly).
  - **TUI-A3 (Owner polish)**: `日期也可以加一个缓存命中率计算，另外，那个R是啥？工具读吗还是啥？我觉得需要维护一行缩写释义在上面或底部不随筛选而变动位置` — approved bottom-pinned fixed abbreviation legend line (`Legend: In=Input · CR=CacheRead · CW=CacheWrite · Out=Output · Reas=Reasoning · Hit=CacheHit · List/Adj=List/Adjusted$`) across all stats views/filters, renamed bare `R` → `Reas`, and enabled `Hit` column on the TUI date/time quadrant (`day`/`hour`/`hour_of_day`/`week`/`month`).
- Stage 2 module ownership:
  - `packages/domain/src/query.ts`, `packages/canonical/src/query.ts`, `packages/live-runtime/src/sql-query.ts`, `packages/live-runtime/src/index.ts`, `docs/guide/query.md`, `docs/guide/queries/anomaly-calls.sql`: 31-column finite SQL `calls` collection sharing the single canonical `computeUsageDiagnosticsReport` owner.
  - `apps/lite-tui/src/model.ts`, `apps/lite-tui/src/stats-state.ts`, `apps/lite-tui/src/stats-query.ts`, `apps/lite-tui/src/state.ts`, `apps/lite-tui/src/input.ts`, `apps/lite-tui/src/stats-anomalies-render.ts`, `apps/lite-tui/src/stats-trace-render.ts`, `apps/lite-tui/src/stats-render.ts`, `apps/lite-tui/src/stats-visuals.ts`, `apps/lite-tui/src/render.ts`: TUI `a:Anom` diagnostics view, interactive `Trace` waterfall, and live-pricing-aware trace resolution.
- Verification (2026-11-21 Stage 2):
  - `pnpm test` passed: 883 package tests (`@cchistory/domain` 103, `@cchistory/canonical` 184, `@cchistory/source-adapters` 283, `@cchistory/live-runtime` 133, `@cchistory/lite-cli` 79, `@cchistory/lite-tui` 101), 4 catalog-refresh tests, and `verify-lite-boundaries.mjs`.
  - `pnpm run verify:governance` passed: 14 JS governance tests, 5 Python doc-checker tests, `verify-architecture-boundaries.mjs` (5 rules across 154 matches), and `scripts/check_docs.py` (37 docs, 17 adapters, 0 errors, 28 advisories).
  - `pnpm run verify:lite-artifact` passed (temporary npm cache) for both the standalone tarball and `npm pack` + local prefix install.
  - `pnpm run mock-data:validate` passed across 198 fixture files; `git diff --check` passed.
  - Direct rendered-frame inspection verified TUI `a:Anom` (128×24) and `Trace` wide (128×24) / narrow (86×20) column alignment & inspector output, plus built CLI `query --sql-file docs/guide/queries/anomaly-calls.sql --params '[5]'` against Claude Code & Codex fixtures.

## Previous work — 2026-11-19 Usability, diagnostics, and terminal visualization

Status: implementation and full repository verification complete; commit and push to `origin/main` authorized.

Owner requests (verbatim):
> 我在考虑易用性、可用性这一块
>
> A/B 还有别的：我作为一个用户，我用它最可能的场景是什么？我让AI来用它我期望用它做什么？它能做到哪些明明已经可以做到的但是只是因为默认配置而没做到的？比如把时间从天变成小时。 在这个工具交付的结果中，怎样的可视化是恰当的？怎样让用户更加地所见即所得？比如，你给我展示数字不如给我额外展示图像，来显示那个所谓的程度，比如，你给我计算了缓存命中率，那把它展现出来明显要比不展现更好。 去想如何更好地服务用户，而不是只摘低垂的果实
>
> 同意，我都认可，除了HTML报告导出以外，你都出方案吧

Approved design & visual/interaction choices (2026-11-19):
- **A1 (CLI `search` default)**: Default to full conversation search (titles + user prompts + assistant replies) on a context-light scan (`retainConversationEvidence: true`), with `--prompts-only` / `--content prompts` for prompt/title-only mode and `--group-by session|message`. `query`/`shell` JSON search keeps legacy default unless `content: "conversation"` is specified.
- **A2 (`stats` / `tui` scope defaults)**: CLI `stats` and `tui` default to machine-wide scope (`--dir <path>` narrows to one directory; `--no-dir` remains accepted). Collection commands (`ls`, `latest`, `sample`, `search`, `tree projects`, `query`, `shell`) retain `--dir=$PWD`.
- **A3 (CLI `help` layout)**: No-arg `cchistory-lite` and `help` print a concise ~25–30 line human-first command synopsis; `help <command>` renders full per-command flags from `agent-contract.ts`; `agent` remains the machine JSON contract.
- **A4 (Hybrid terminal visualization)**: Full terminal visuals in CLI `stats` and TUI stats dashboard (`i`) — 5-component stacked cost-mix bar, dual-marker quota pace gauge, cache hit rate + bar + estimated savings + `>200K` tier call count, time trend sparkline, and inline share bars + cache-hit column on rollup tables (responsive to terminal width, `NO_COLOR=1`/non-TTY safe).
- **A5 (Execution plan & boundaries)**: Approved visual/interaction mockups for Stage 1 (diagnostics, hourly/session dimensions, terminal visualization, Top Sessions drill-down, TUI pricing export) and Stage 2 (full-conversation CLI search, full reply `show` & Markdown export, unified CLI/TUI entry & forwarding, TUI clipboard/exit-print-resume/CJK search, concise help). Static HTML report export explicitly excluded; zero-store, read-only source, one-way layering, and canonical semantics invariants preserved.

Pre-code judgment:
- Executor: preserve zero-store, read-only sources, offline pricing, `auditProjectionConsistency`, and additive JSON compatibility while delivering both stages end-to-end.
- Collaborator: turn already-computed canonical signals (local hours, per-call cache savings, `>200K` context tiers, 5-part cost shares, session families/tools, masked conversation evidence) into default-on, immediately visible outputs and one-keystroke workflows.
- Architect: keep all usage diagnostics, time-bucket selection, quota pace math, session enrichment, and search matching in `packages/canonical` (pure, storage-neutral); keep `apps/lite-cli` and `apps/lite-tui` strictly presentation/interaction layers (`stats-visuals.ts`, `help.ts`, `clipboard.ts`).

Scope & module ownership:
- `packages/domain/src/index.ts`, `packages/domain/src/usage-pricing.ts`: `"hour"` / `"session"` dimensions, `UsageEfficiencyMetrics`, `UsageCostShares`, `QuotaPaceProjection`, `UsageSessionRollupMeta`, `UsageHourlyProfileCell`, and additive `UsageCostBreakdown` savings/tier counters.
- `packages/canonical/src/usage-time.ts`, `packages/canonical/src/usage-pricing.ts`, `packages/canonical/src/usage.ts`, `packages/canonical/src/usage-diagnostics.ts`, `packages/canonical/src/usage-breakdown.ts`, `packages/canonical/src/conversation-evidence.ts`: hourly bucketing & `resolveDefaultTimeBucket`, per-call cache savings & `>200K` tier counting, efficiency/quota pace/24h profile/enriched `by_session` computation, and `sourceIds` filtering on conversation evidence search.
- `packages/live-runtime/src/index.ts`: passes session contributions & families into usage aggregations, wires `sourceIds` through `searchConversation`, and re-exports canonical diagnostics helpers.
- `apps/lite-cli/src/stats-visuals.ts`, `apps/lite-cli/src/stats-command.ts`, `apps/lite-cli/src/stats-render.ts`, `apps/lite-cli/src/help.ts`, `apps/lite-cli/src/json-v2.ts`, `apps/lite-cli/src/agent-contract.ts`, `apps/lite-cli/src/index.ts`: terminal visuals, auto-hourly & session stats, machine-wide `stats` default, conversation-default `search`, full reply `show` & Markdown `export`, sibling TUI launching & option forwarding, and concise single-source help.
- `apps/lite-tui/src/stats-visuals.ts`, `apps/lite-tui/src/clipboard.ts`, `apps/lite-tui/src/stats-state.ts`, `apps/lite-tui/src/stats-query.ts`, `apps/lite-tui/src/stats-render.ts`, `apps/lite-tui/src/model.ts`, `apps/lite-tui/src/state.ts`, `apps/lite-tui/src/input.ts`, `apps/lite-tui/src/render.ts`, `apps/lite-tui/src/index.ts`: dashboard visuals, `hour` bucket, `S` Top Sessions drill-down, `E` guarded pricing export, `y`/`Y`/`R` copy & exit-print-resume, `--dir`/`--stats`/`--since`, `Ctrl+F` on-demand conversation search, and 2-char CJK auto-search.

Follow-up (2026-11-20) — official GPT-6.2 Sol / Astra list rates:

> 下面是价格,你更新一下本地的cchistory-lite 然后 commit and push
>
> gpt-6.2-sol $2 / $0.10 / $10；gpt-6.2-astra $8 / $0.40 / $40（Astra 为 Sol 的 4 倍）。Sol 和 Astra 均有官方定价。codex-auto-review 通过 ChatGPT 账号登录 Codex 时免费，且不消耗套餐额度；OpenAI 未公布其独立 API 单价。

Approved follow-up choices:
- Add `gpt-6.2-sol` (`$2 / $10 / $0.10` per 1M input/output/cache-read) and `gpt-6.2-astra` (`$8 / $40 / $0.40`) as official-price supplements; upstream catalog entries retain precedence.
- Keep `codex-auto-review` unpriced rather than a $0 API row.
- Leave 272k long-context multipliers and cache-write rates for a later upstream refresh; the owner table listed the three headline rates.

Verification (2026-11-20 GPT-6.2 pricing):
- `pnpm run build:lite` passed.
- `pnpm test` passed: 875 package tests (`@cchistory/domain` 103, `@cchistory/canonical` 181, `@cchistory/source-adapters` 283, `@cchistory/live-runtime` 132, `@cchistory/lite-cli` 76, `@cchistory/lite-tui` 100), 4 catalog-refresh tests, and `verify-lite-boundaries.mjs`.
- `pnpm run verify:governance` passed: 14 JS governance tests, 5 Python doc-checker tests, `verify-architecture-boundaries.mjs` (5 rules across 144 matches), and `scripts/check_docs.py` (37 docs, 17 adapters).
- `pnpm run verify:lite-artifact` passed (temporary npm cache) for the standalone tarball and `npm pack` + local prefix install.

Follow-up polish (2026-11-20) — `gemini-4-neon` pricing + stats visualization & Matrix redesign:
> gemini-4-neon的价格补一下
>
> 那个颜色的条带太短了以至于没有区分懂，200美金和3美金看起来差不多；而且没对齐, 而且hour没有考虑hour of the day，22:00和1:00竟然是连在一起画图的, 而且matrix 视图有一种，我不知道你想让我看什么的感觉，细节都被遮住了或者漏掉了，time被遮得只剩下月份，in/out/cr/cw/ mit都不展示？

Approved follow-up choices:
- Max-normalized 10–12 column 1/8th-block bars (`▏▎▍▌▋▊▉█`, 80–96 levels) and strict fixed column widths across CLI and TUI quadrants (`$200` full bar vs `$3` thin 1/8th sliver; zero column jitter).
- Gap-filled chronological `hour`/`day` series (`buildDenseTimeSeries` / `densifyShortHourlyRollupRows` so empty hours `23:00`/`00:00` between `22:00` and `01:00` never collapse) plus `hour_of_day` (`00:00`–`23:00`) bucket & 24-hour clock rhythm charts across CLI and TUI.
- Redesigned TUI Matrix view (`apps/lite-tui/src/stats-matrix-render.ts`) defaulting to `Project × Model` with `g` grouping cycle (`Project × Model` / `Model × Time` / `Project × Time` / `All 4`), unclipped bucket-aware time formatting, full `In / CR / CW / Out / Hit / Mult / List$ / Adj$` columns (plus `←/→` column paging on narrow screens), and a pinned 2-line selected-row detail inspector; CLI Matrix also adds `CacheW` and `Mult`.
- Added official Google `gemini-4-neon` pricing (`$3 / $15 / $0.15` per 1M input/output/cache-read tokens, verified against `models.dev/api.json` & Google AI pricing) to `model-pricing-catalog.ts` (2,563 models) and `refresh-models-dev-pricing.mjs` supplements.

Verification (2026-11-20):
- `pnpm run build:lite` passed across all 6 workspace packages.
- `pnpm test` passed: 874 package tests (`@cchistory/domain` 103, `@cchistory/canonical` 180, `@cchistory/source-adapters` 283, `@cchistory/live-runtime` 132, `@cchistory/lite-cli` 76, `@cchistory/lite-tui` 100), 4 catalog-refresh tests, and `verify-lite-boundaries.mjs` (zero store/server leaks).
- `pnpm run verify:governance` passed: 14 JS governance tests, 5 Python doc-checker tests, `verify-architecture-boundaries.mjs` (5 rules across 144 matches), and `scripts/check_docs.py` (37 docs, 17 adapters, 0 errors).
- `pnpm run verify:lite-artifact` passed (with temporary npm cache) for both the standalone tarball and `npm pack` + local prefix install.
- `pnpm run mock-data:validate` passed across 198 fixture files; `git diff --check` passed.
- Direct built-binary fixture checks verified CLI `stats` (1/8th fractional bars, gap-filled trend, `Hour of day (00-23)` + ruler, `--by hour_of_day`, Matrix `CacheW`/`Mult`), TUI 130×28 Quad alignment, and TUI 120×22 Matrix (`Project × Model` default, `g` grouping cycle, unclipped `MM-DD HH:00` time, narrow `←/→` column paging, and pinned 2-line `Selected` inspector).

## Previous work — 2026-11-18 General model-name pricing resolution

Status: implementation and verification complete. Commit and push to `origin/main` authorized;
the owner will run the GitHub Release workflow for `0.8.1`.

Owner request (verbatim):
> 那就把 ccusage 的通用模型名称匹配逻辑也学过来，覆盖这类后缀和别名，别每个模型都手动补映射。Fast 这种独立费率要区分清楚，验证后 commit and push。

Pre-code judgment:
- Executor: preserve offline/read-only execution, current CLI/TUI presentation and pricing-config contracts; deliver generic matching and verify actual costs before commit/push.
- Collaborator: replace per-version Grok Build aliases with catalog-driven rules and preserve opaque Gemini routing aliases and explicit user overrides.
- Architect: keep name matching and rate-variant boundaries in one pure canonical owner, separate from cost arithmetic and source I/O; preserve numeric model versions and deterministic results.

Reference: ccusage `58866ba681343634ab6e5add61f18f3b70aa98f7` / 20.0.51, re-fetched on 2026-11-18. Inspect `pricing.rs` (`find_with_fallbacks`, `find_entry_with_fallback`, `pricing_key_matches`, `contains_pricing_key`, `suffix_starts_with_numeric_model_version`, exact-only catalog rules) and `model_aliases.rs` (configured aliases preserve Fast suffixes). Use normalized separators and bounded longest-key matching, with exact/explicit precedence and separate billing variants. Keep incomplete/ambiguous matches unpriced with their raw model evidence.

Acceptance: fixture-based matching/version/alias/variant counterexamples, per-call Fast and standard cost comparisons, CLI JSON pricing explanations, bounded comparison with the upstream binary, all four repository gates, fresh-context review for the repeated model-price concern, and a clean committed/pushed main branch.

Implementation: `model-name-matching.ts` owns catalog-driven names, input suffix normalization,
provider prefixes, alias chains, numeric boundaries and independent rate qualifiers. Removed
the three manual Grok Build/Fast aliases from both snapshot and generator; retained actual Fast
prices and opaque Gemini aliases. Exact authored spelling precedes equivalent separators, and
ambiguous/missing rates keep unpriced tokens. Per-aggregation model resolutions avoid repeated
catalog scans while later in-memory calibration reads the current config.

Evidence: the fixture's 13-case replay through ccusage 20.0.51 agrees on ordinary Build,
provider/date/alias prices ($0.0085 per 1k input + 1k cache + 1k output) and the 4.70 version
boundary. The replay preserves contrary evidence: ccusage falls back to ordinary rates for
4.7/4.6 Fast, while Lite uses the official 4.7 Fast supplement ($0.017) and retains 4.6 Fast as
unpriced. Built CLI mixed-call output is 603,031 tokens / $1.500366 / 3,000 unpriced tokens,
with separate standard/Fast explanations. A Node 22.23.5 / 256-MiB-heap synthetic run of
100,000 calls across four raw model names took 19 ms for cost aggregation (86 MiB process RSS);
225M priced plus 75M unpriced tokens were retained. This measures that bounded fixture shape.

Independent review: fresh context `model_matching_review` first judged goal alignment, pure
canonical ownership, offline/source boundaries, per-call context prices and docs consistent.
It then recorded two P2 findings: normalization of alias keys widened a specific `private-high`
alias to sibling inputs; old `preview/latest` alias fallbacks were lost. Both findings remain
part of the review record: the fix normalizes only the request's suffixes, retains full alias
keys, and restores preview/latest compatibility. Additional author counterexamples cover
suffix-only/numeric-only names, a separately priced normalized preview entry, and nested
gateway/provider names retaining their most specific price or alias. The reviewer subsequently
found a third P2: inherited Fast aliases with colliding separator spellings depended on object
insertion order. Inheritance now prefers authored prefixes and collects all equally specific
normalized targets; conflicting targets remain unpriced. Every synthetic case reverses both
catalog and alias insertion order. Canonical's 174 tests pass after these repairs. The original
reviewer closed all three P2 findings, independently passed 96 synthetic cases, confirmed
source/dist agreement across 119 cases and 132 matching/pricing tests, and rechecked the built
CLI's 200,312 tokens / $0.3505255 with matching model/day totals. No findings remain open.
Final full gates pass: `build:lite`, `pnpm test` (858 package tests + 4 catalog tests),
`verify:governance`, and `verify:lite-artifact` with a temporary npm cache. All 198 fixture
files pass sanitization/layout validation, and `git diff --check` passes. Source inputs,
offline execution and CLI/TUI presentation retain their existing contracts. The GitHub
Release workflow owns the `0.8.1` version bump and tag.

## Previous work — 2026-11-17 Model pricing refresh and Codex accounting comparison

Status: implementation and verification complete in the local working tree.

Owner request (verbatim):
> 更新一下模型，比如，grok-4.6-build之类的。从 [https://github.com/ccusage/ccusage](https://github.com/ccusage/ccusage) 进行学习和理解，获取它的数据源或沉淀的价格映射记录、代码路径和解析方式。纳入现有的统计模块。
>
> 另外，我注意到，现有的codex统计存在不准的情况，我大致算了一下，在另一台服务器上，比真实统计少了约10%计量 不知道是从哪里少的，你可以和ccusage做对比

Owner clarification (verbatim):
> token总量吧，因为我走API网关的，它没有阶梯计费，但是它统计的总量就是比我们多了一些些，它甚至还有按每次请求的token来对账的，所以我认为这里应该是我们这个项目的一些问题

Pre-code judgment:
- Executor: retain read-only sources, zero-store, existing CLI/TUI layout, canonical semantics, and compatible public projections.
- Collaborator: refresh model coverage and reproduce accounting gaps on sanitized fixtures; preserve server reconciliation as a separately observed outcome.
- Architect: adapters retain native usage and identity; canonical owns independent calls, compaction reconciliation, time attribution and cost; offline prices have reproducible upstream provenance.

Reference: ccusage `58866ba681343634ab6e5add61f18f3b70aa98f7` (2026-11-17), including its pinned LiteLLM revision and models.dev snapshot/rules. Initial local findings: cumulative-only Codex usage is discarded; reply-dependent accounting loses calls without text; last-only events are treated as checkpoints; per-turn time bucketing shifts calls across date filters. Inspect compaction records and archived roots as additional candidates. The owner clarified that the comparison concerns token totals from a flat-price API gateway with per-request accounting. The server's exact request ledger and time range remain external inputs.

Implementation: [ccusage accounting comparison](docs/research/2026-11-17-ccusage-accounting.md) records pinned source paths, 2,562 offline model prices, Grok Build alias and per-call context rates, Codex independent calls/compactions/counter resets, active/archive copy preference, and equal-input observations. The first independent reviewer's initial findings and closed-loop results remain in that record; a fresh second pass and both reviewers' closed-loop re-verifications are complete. All reported root flaws are resolved in their exact reproductions.

Acceptance: focused counterexamples and fixture projection audit, built CLI stats with matching filters, required build/test/governance/artifact gates, documented upstream paths and remaining scope. Runtime pricing stays offline; local config overrides retain priority.

Verification completed 2026-11-18 (Node 22.23.5, pnpm 10.30.3): `build:lite`, `pnpm test` (734 package tests + 3 catalog-refresh tests), `verify:governance`, and `verify:lite-artifact` all passed on the final implementation. Fixture layout/sanitization passed for 197 files; `git diff --check` passed. The artifact's initial npm-cache `EPERM` was resolved by using a temporary npm cache, then the complete extracted/installable artifact verification passed.

Built CLI and ccusage 20.0.51 agree on the synthetic corpus: 200,312 tokens, all token components and UTC dates, $0.3505255. Runtime counter/inheritance fixtures have zero projection issues, including whole-request checkpoint tier pricing. Equal-input native observation against prior HEAD `03d5752` covered 66 sessions / 102 real user turns: 603,577,610 prior tokens versus 681,222,584 corrected, recovering 77,644,974 (11.40% of corrected total). Source diagnostics retain 83 unsupported response-item warnings and zero projection issues. The owner's remote gateway ledger remains the input for exact server reconciliation. Source safety and the existing CLI/TUI layout are preserved.

Follow-up — 2026-11-18 commit and 0.8.1 preparation (verified; commit and push authorized):

Owner request (verbatim):
> grok-4.7-build呢，也有的话，就commit and push，我会去github发一个小版本，现在应该要发0.8.1了

Synchronized the published `v0.8.0` / `bed229c` release commit from `origin/main`, preserving
all accounting work. Added `grok-4.7-build` and distinct official Fast prices and updated
Unreleased notes. The combined tree passes `build:lite`, 735 package tests + 4 catalog tests,
`verify:governance`, `verify:lite-artifact`, 197-fixture validation, and the read-only
`release:prepare -- 0.8.1 --check-only` preflight. Delivery is authorized to `origin/main`. The owner will
run the GitHub Release workflow with `0.8.1`; that workflow owns the version bump and tag.

## Previous work — 2026-11-17 Multi-dimensional token stats, cross-filtering, pricing, and quota reconciliation

Status: implementation and verification complete in the local working tree.

Owner request (verbatim):
> 我需要优化一下token统计在CLI/TUI的展示，一方面是现在的布局和展示效果和用户体验，好像不能同时看到按项目*模型*工具*时间的统计，也不支持以上几个维度的filter，这是一个用户体验问题，需要你的思考。用户故事是，我想知道我烧的token值多少钱，我想知道我这个时间段大约用了多少额度（因为正好我的周限、月限用了xx%，我想对个帐），还要支持不同的模型用不同的模型倍率，因为如果我对不上帐，那有可能是某个模型的某种计价（比如缓存）是有额外的倍率的，模型价格参考models.dev/api.json ; gemini-pro那个现在是carbon，flash是hydrogen

Approved choices (2026-11-17):
- TUI layout & interaction: 2×2 four-dimension interactive dashboard (`Project`, `Model`, `Source`, `Time`) with `Space`/`Enter` cross-filtering, `v` full-width matrix breakdown view, and `m` in-memory multiplier/alias/quota calibration drawer.
- Pricing & multipliers: bundled offline `models.dev/api.json` snapshot + built-in aliases (`gemini-pro-orchestrator` → `gemini-4-carbon`, `gemini-flash-worker-agy` → `gemini-4-hydrogen`) + explicit local JSON overrides (`--pricing`, `CCHISTORY_PRICING_CONFIG`) and inline CLI flags; zero runtime network calls or persistent store writes; manual local catalog refresh script (`scripts/refresh-models-dev-pricing.mjs`) + `--export-pricing` config helper.
- Dual-layer cost & quota model: preserve raw `models.dev` list USD cost (`list_cost_usd`) alongside multiplier-adjusted cost (`adjusted_cost_usd` = `model_multiplier × component_multiplier`) and period quota percentage (`quota_percent`).
- Time & scope defaults: local timezone day/week/month bucketing, `rolling_7d` default week mode (switchable to `iso_week` / `custom_reset`), CLI `stats` preserves `--dir=$PWD` default with explicit scope notice and `--no-dir` hint.

Scope & module ownership:
- `packages/domain/src/usage-pricing.ts` & `packages/domain/src/index.ts`: pure usage, pricing, multiplier, matrix, and breakdown contracts.
- `packages/canonical/src/model-pricing-catalog.ts`, `packages/canonical/src/usage-pricing-config.ts`, `packages/canonical/src/usage-pricing.ts`, `packages/canonical/src/usage-time.ts`, `packages/canonical/src/usage.ts`, `packages/canonical/src/usage-breakdown.ts`: separated `cache_read` / `cache_write`, reasoning double-count reconciliation, timezone-aware bucketing, cross-filtering, matrix aggregation, and dual-layer cost/quota computation.
- `packages/live-runtime/src/index.ts`: snapshot APIs `getUsageMatrix` and `getUsageBreakdown` (with row caching) and re-exported canonical pricing/time helpers.
- `apps/lite-cli/src/stats-command.ts`, `apps/lite-cli/src/stats-render.ts`, `apps/lite-cli/src/json-v2.ts`, `apps/lite-cli/src/index.ts`, `apps/lite-cli/src/agent-contract.ts`: multi-dimension `--by`, `--model`, `--from`/`--to`/`--since`, `--tz`, `--week-mode`, `--sort`, `--pricing`, `--alias`, `--multiplier`, `--cache-read-multiplier`, `--cache-write-multiplier`, `--quota`, `--explain-pricing`, `--export-pricing`, tabular CLI output, and additive JSON output.
- `apps/lite-tui/src/stats-state.ts`, `apps/lite-tui/src/stats-query.ts`, `apps/lite-tui/src/stats-render.ts`, `apps/lite-tui/src/model.ts`, `apps/lite-tui/src/state.ts`, `apps/lite-tui/src/render.ts`, `apps/lite-tui/src/input.ts`, `apps/lite-tui/src/index.ts`: 2×2 interactive dashboard, full-column matrix view, and multiplier/alias/quota calibration drawer.

## Previous work — 2026-11-17 Maintenance fixes, Python doc governance, and 0.8.0 release prep

Status: implementation and verification complete in the local working tree; owner
authorized closeout, verification, and releasing `0.8.0`. Reused `template-project`
doc-governance principles via a focused zero-dependency Python checker
(`scripts/check_docs.py` + `scripts/test_check_docs.py`) and repaired identified
repository gaps:

- Closed reverse-layer import gaps by adding `@cchistory/lite-cli` and
  `@cchistory/lite-tui` to `architecture-rules.json` and `scripts/verify-lite-boundaries.mjs`,
  with a regression test in `scripts/verify-architecture-boundaries.test.mjs`.
- Bounded TUI `contextOverlay` via `BoundedCache` (refreshing stale overlay entries
  while keeping base snapshot priority) and moved unlinked bucket `lastActivityAt`
  derivation into canonical `resolveLatestTurnActivityAt`.
- Restored the eight missing sanitized Gemini fixture paths (`D6`) by anchoring
  `/tmp/` in `.gitignore`, bringing `mock_data` validation to 190/190 passing files.
- Updated `README.md` (`17` registered sources, plain-language `read_status` line),
  `CHANGELOG.md` `[Unreleased]` (Antigravity SQLite, per-model usage, and fixes),
  and `scripts/release-prepare.mjs` (accepting leading `--` from `pnpm run`).
- Evaluated `origin/feat/grok-bot-default-dir` (`54442d4`): deferred merging because
  matching cwd-less `grok_bot` sessions under every `--dir` leaks unrelated chats
  into project-scoped queries and token stats.
- `U1` remains owner-owned manual acceptance below.

## Previous work — 2026-11-16 Antigravity SQLite history and usage

Status: implementation is complete, built and verified. The owner authorized
committing and pushing this work on 2026-11-16; the destination is `origin/main`.

Commit preflight — 2026-11-16: all four required commands were rerun on the combined
tree with Node 24.22.1 and the pinned pnpm 10.30.3. `build:lite`, `pnpm test`
(709 tests plus dependency boundaries), `verify:governance` (13 tests, 5 rules,
125 matches), and `verify:lite-artifact` passed. All 182 fixture files pass layout
and sanitization; the eight previously recorded Gemini scenario omissions remain.

Follow-up — model breakdown and use: complete in the local working tree. The
owner asked to split consumption by model and use the local build. The existing
`stats --by model` and TUI model dimension are retained. Independent native calls
now use their recorded models within mixed-model user turns. Overview/source/
project/day rollups count unique turns so model switches preserve overall counts.
A sanitized generation fixture and actual CLI reads verify the split. Local
commands use the available Node runtime and built CLI directly.

The mixed-model fixture first reproduced incorrect attribution: a second model's
35 tokens were included in the first model's 1,223-token row. The same actual
runtime now reports 1,188 and 35 separately. Model-less calls retain `unknown`.
Model rows count each participating user turn once; overview/source/project/day
counts deduplicate those identities across models. Native CLI model totals sum
to the previously reconciled aggregate, with no observed read/projection issues.

Follow-up checks: recompiled canonical output; **709 package tests** (103 domain,
42 canonical, 280 adapters, 128 runtime, 69 CLI, 87 TUI) and dependency boundaries
passed. The final missing-model edge case passed focused canonical/runtime checks;
**13 governance tests / 5 rules / 125 matches** passed. Standalone extraction and
local npm installation passed against the current compiled output, reusing the
unchanged surface builds. Native model names and account totals stay outside the
repository. The usage guide documents `i` and the model dimension in the existing
TUI; CLI access remains `stats --by model`. The owner subsequently authorized
committing and pushing the combined adaptation and model-accounting changes.

Owner request: adapt Antigravity so the owner can inspect conversation history and
token consumption. The installed 2.32.1 uses per-conversation SQLite databases
under `~/.gemini/antigravity/conversations`, with protobuf steps and independent
generation records. The existing adapter covers older live/state/brain evidence.

Implement direct read-only SQLite parsing at the adapter boundary, preserving
canonical conversation identity, project attribution, related sessions and option-B
usage. Count each generation once through its explicit step indices/execution ID;
retain malformed or unsupported evidence and diagnostics. Reuse existing CLI/TUI
views. Preserve legacy inputs, zero-store behavior and source read-only access.

Native numeric reconciliation exposed two existing canonical accounting limits:
tool-only turns lose signals when there is no assistant text reply, and sessions
with no user turn fall outside turn-only aggregates. Preserve independent native
model calls on the canonical session, with nullable own-turn references. Sum the
assigned calls for turn usage and include unassigned calls in session/family and
aggregate usage while retaining actual user-turn counts. The projection audit,
fixture matrix and repository contract cover these identities and totals together.

Acceptance: sanitized SQLite fixtures, missing/empty/corrupt and malformed input,
cache/reasoning accounting, repeated generation metadata, assistant-only and
delegated identity, targeted reads and WAL refresh; zero projection issues through
the runtime and actual CLI reads. Run build, package/boundary, governance, fixture
and extracted-artifact checks. Native verification uses the adapter after schema
inspection and reports observed coverage separately. Commit and push are now
authorized by the owner.

Delivery verification: `build:lite` (including the artifact verifier's fresh build),
**707 package tests** (domain 103, canonical 41, adapters 280, runtime 127,
CLI 69, TUI 87), dependency boundaries and **13 governance tests / 5 architecture
rules / 125 matches** passed. Fresh standalone extraction and local npm
installation both read the SQLite fixture with correct parent, child and
assistant-only usage. All **182 fixture files** pass layout and content
sanitization. Full fixture validation retains exactly the eight previously
recorded missing Gemini scenario paths. Whitespace checks pass.

Native acceptance: actual CLI statistics, recent-session SQL and a bounded
question/answer page succeeded on the installed 2.32.1 data with zero observed
read losses or projection issues. An independent read-only sum of numeric
generation counters agreed with the canonical aggregate. Native files changed
during the comparison window, so this is an observed reconciliation rather than
an atomic-read claim. Native transcripts, identifiers and account totals remain
outside the repository and fixtures.

## Current work — 2026-10-15 Grok Bot review fixes

Status: complete. The experimental source and the reviewed repairs are integrated
into `main` following the owner's merge authorization. The recorded merge blockers
below are closed for the checked fixture cases. Repair commit `3c2993b` is on
`codex/grok-bot-source-fixes`, based on `origin/feat/grok-bot-source-0.7` at
`ae9a734`. The authorization includes merging and pushing; no release is part of
this work.

Preserve the experimental source's store-first behavior, source identity, read-only
access and canonical projection contract. Inventory both native shapes without
opening SQLite during discovery. Prefer a store only after its normal budgeted
parse yields conversation evidence, then skip the corresponding JSONL within that
attempt. Retain non-message and malformed store evidence, expose parse losses, and
use JSONL when the store cannot supply conversation evidence. Remove the process-wide
mtime cache so WAL changes are observed on the next scan. Apply the shared canonical
masking rules to the final selected title, including profile and recovered names,
before truncation.

Acceptance: regression fixtures for title masking, event/malformed/unsupported-only
stores, corrupt databases, both native shapes and WAL insert/delete refreshes;
zero runtime projection issues; Grok Bot fixture layout/content validation; build,
package/boundary tests, governance and standalone/local-npm artifact checks. Keep
the eight pre-existing missing Gemini scenario paths visible. Verification uses
sanitized fixtures only and makes no native-capacity claim.

Pre-fix evidence at `ae9a734`: all 686 package tests passed, but fixture-derived
event-only/malformed-only stores and a WAL delete returned zero sessions and no
loss audits despite valid JSONL. A synthetic maskable token appeared in an actual
CLI SQL title while the turn text was masked. Fixture validation added 12 layout
failures beyond the eight existing Gemini omissions. The repair adds regression
coverage at the adapter and actual reader/SQL projection boundaries; valid stores
still avoid reading their duplicate JSONL, rather than decoding both shapes on
every ordinary scan.

Initial repair verification, including the title-cut follow-up: `build:lite`, **691 package tests** (domain 103, canonical 40,
adapters 270, runtime 122, CLI 69, TUI 87) and dependency boundaries passed.
Governance passed **13 tests / 5 rules / 122 rule-file matches**. Standalone
extraction and local npm installation passed the artifact verifier, including a
Grok Bot SQL read over both native shapes with a synthetic maskable profile name
across the display-cut boundary.
All **175 fixture files**, including 13 Grok Bot files, passed layout and content
sanitization. Full `mock-data:validate` still reports exactly the eight pre-existing
missing Gemini scenario paths and no new findings. Whitespace checks passed.
The WAL regression observed inserts and deletes through actual reader refreshes
with unchanged main-file mtime; all fallback/SQL cases had zero projection issues.
Temporary test roots, package installs and the isolated npm cache were removed.
Changes are uncommitted and unpushed; no native-history or release claim is made.

The initial title regression set passed, but a further boundary check found that
masking an already truncated title left a short token fragment unrecognized.
The final repair applies the shared masking
function before truncation, matching the existing title-hydration discipline;
user, profile and recovered-name regressions cover the cut in both native shapes.
An empty canonical title stays empty instead of falling back to raw evidence.

Merge-readiness reassessment — 2026-10-15:

- P1: Grok Bot's `[SAND_HIDDEN_PROMPT]` prefix was added to the shared synthetic
  classifier without a platform boundary. The main branch's splitting function
  classifies the same literal input as authored. In the candidate's actual Codex
  fixture read, adding that prefix to the otherwise unchanged user request yields
  zero turns and zero authored-search hits, with no loss audits or projection issues;
  the ordinary control yields one turn and one hit. Shared title normalization also
  strips literal `[t123]` from a Codex title. Scope Grok-specific injection and title
  cleanup to the corresponding native source and add non-Grok countercases.
- P2: A Grok store message with a missing or unrecognized role is interpreted as
  assistant evidence. It then qualifies for store preference and suppresses valid
  JSONL. Fixture-derived missing-role and unknown-role cases each yielded zero turns,
  zero diagnostics and a skipped fallback. Keep unsupported role evidence with a
  diagnostic and allow fallback instead of treating an inferred actor as successful
  conversation parsing.

These are bounded sanitized counterexamples, not observations of native failure
frequency. Reused prior build/package/governance/artifact results still apply to the
unchanged production code, but the 691-test suite does not cover these cases. The
eight existing Gemini omissions remain separate from these merge blockers. A fresh
fetch confirmed `origin/main` at `d8725e8` and the Grok branch at `ae9a734`; all repair
changes are still local and uncommitted. This assessment changed only this task
record, without merging, committing, pushing or implementing the new findings.

Follow-up repair authorized by the owner: scope hidden-cue classification to Grok
Bot, preserving separate envelope parts until classification before joining real
authored text. Keep literal Grok marker and
timestamp text in shared title normalization; the Grok Bot title helper remains
responsible for its native cleanup. Preserve store messages with unsupported or
missing roles as unknown evidence with a parse-loss diagnostic, so they cannot
supersede usable JSONL. A genuine assistant-only store must still be preferred,
with its message retained under `turn_id: null` and no invented user turn.
Regression acceptance includes literal marker titles/search/evidence through the
actual Codex and Claude runtime, hidden cues in multiple text envelopes, retained
unsupported role payloads and the existing projection and artifact gates.

Follow-up result: the new source-isolation, shared-title and unsupported-role
regressions each failed against the earlier repair. They now pass, including
missing, unknown, empty and non-string roles with the original payload retained.
A mixed-envelope countercase also showed that joining hidden and real queries
before classification discarded the real request. Both envelope orders now keep
the real query; ordinary multiple queries retain their existing joined text.
The genuine assistant-only store remains preferred, with no invented turn.

Final verification after the follow-up: `build:lite`, **696 package tests**
(domain 103, canonical 40, adapters 272, runtime 125, CLI 69, TUI 87), dependency
boundaries and governance (**13 tests / 5 rules / 122 rule-file matches**) passed.
Fresh standalone extraction and local npm installation passed the artifact verifier,
including both installed Grok Bot SQL checks. Runtime cases assert zero projection
issues, preserved Codex/Claude literal-marker titles, search hits and message
identity, safe fallback and assistant-only evidence. All **175 fixture files**
(13 Grok Bot files) pass layout and sanitization; full fixture validation still
reports exactly the eight pre-existing missing Gemini paths. Whitespace checks
passed. Temporary fixture roots, installs and the isolated npm cache were removed.
Integration — 2026-10-15: combine repair commit `3c2993b` with `main` at `d8725e8`.
The only merge conflict was this task record; the complete 0.7.0 release-verification
record from `main` is retained below. The integrated tree matches the tested repair
outside this record, so the build, package, governance and artifact results above
remain applicable. Remote integration is confirmed through Git and the push-triggered
CI run. Fixture results do not establish native completeness or an independent
review, and no release is performed.

## Previous work — 2026-10-14

Status: complete and published as **0.7.0**. The owner authorized commit, push, a new tag and
npm publication, then manually started the existing Release workflow. Implementation commit
`4838268` is on `main`; its Linux/macOS, architecture and artifact
[CI run](https://github.com/aaaAlexanderaaa/cchistory-lite/actions/runs/38500987563) passed.
The [0.7.0 Release run](https://github.com/aaaAlexanderaaa/cchistory-lite/actions/runs/38545609407)
passed every release gate, published to npm, and created release commit
`14b901f040310a2eeeed285c6cc70831e9421070` and tag `v0.7.0` at that commit.
[npm](https://www.npmjs.com/package/@cchistory/lite/v/0.7.0) reports version/latest 0.7.0 and a
SLSA provenance attestation. The [GitHub Release](https://github.com/aaaAlexanderaaa/cchistory-lite/releases/tag/v0.7.0)
is public, final, and carries `cchistory-lite-0.7.0.tgz`.

Post-publication verification installed the exact npm version and separately downloaded the
GitHub tarball, matched its SHA-256 against release metadata, and exercised both actual packages:
CLI version, delegated identity, evidence cursor continuation, older-message citation, stage
diagnostics and shipped-skill equality passed. The local checkout fast-forwarded to the release
commit and fetched the tag; a local build passed and both CLI/TUI report 0.7.0. Temporary install,
archive and metadata-cache state is removed after verification.

The earlier automated dispatch returned HTTP 403 for the CLI token, and browser access was not
approved. The owner's manual dispatch resolved the blocker without changing credentials or
bypassing CI. The records below retain their pre-release measurement scope; publication does not
turn fixture capacity observations into native-history acceptance or universal performance claims.

Speed acceptance: compare the frozen pre-speed working-tree build and candidate on identical
fixture evidence and requests, including large SQLite, a large logical JSONL session, many small
sessions and whole JSON. Measure native-query/normalization/interpretation work and first-read
elapsed/RSS; preserve correct answers, citation identity, ordering, usage, scope and honest gaps.
First remove repeated expensive native-query work and JSON roundtrips; evaluate narrower source
selection and optional context formatting against their actual correctness/benefit. No blind project/cwd
filter, skipped evidence, relaxed guard, persistent cache, source write or visual redesign is
authorized by this work. Finish regression/projection matrices, repository/release gates and
evidence at the existing owners; do not create separate phase handoffs.

The owner requested a deep project assessment, clarified Agent recall of answers, decisions and
context as the primary outcome, and raised ordinary-machine resource failures, 100 MB+ sessions
and observability. ZCode was an example rather than the task boundary. The owner then asked for
learning from template-project, challenged the initial written discipline update, authorized one
fresh-context assessment, and accepted implementation through completion. The optional structured
stderr diagnostic direction was explicitly reviewed and approved; stdout remains compatible.

- Complete: template comparison and working discipline, preserving original product invariants,
  fixture/native-history boundaries, visual approval, projection requirements and release gates.
- Complete: one authorized independent first-context read-only assessment plus the small ordinary
  warm-context countercase. Their first verdicts and evidence limits remain at the evidence owner.
- Complete: goal-grounded project assessment with necessity/importance/ROI distinctions, shared
  mechanisms, strongest alternatives and limits. It records the preimplementation baseline.
- Complete: ZCode native allocation/retention repair; large Codex/Claude/Factory JSONL parsing
  and growing-record admission; guarded whole-file admission without the false fallback size cap.
- Complete: optional runtime/CLI/shell diagnostic JSONL, preserved result contracts, message-grouped
  older-answer search, immutable prepared paging, bounded derived caches and stable eviction scores.
- Complete: fixture decision/mention/reversal/citation journey, delegation/null-turn identity,
  cache/refresh/failure regressions, projection matrices and source-read-only checks.
- Complete: actual 16 GiB host baseline/current comparisons on five equal-input synthetic shapes,
  including a 134 MiB single logical session, 107 MiB whole JSON and ~1.408 GB SQLite database.
  All current cases recover the expected answer with zero projection issues and read losses;
  the small-session control and intermediate regressions remain explicit.
- Complete at the capacity/recall checkpoint: build, **668 package tests** plus dependency boundaries,
  **13 governance tests**, **5 architecture rules / 118 matches**, standalone/local-npm artifact checks, all **12 schema**
  checks with actual outputs, shipped-skill validation, link/preservation and whitespace checks.
- Complete: cheaper ZCode inventory admission, borrowed decoded AMP/ZCode records with exact
  byte ownership, shared AMP root decoding, canonical omission of discarded tool/system display
  formatting, and JSONL delimiter/buffer/tail improvements. Native project/cwd pushdown was
  evaluated and omitted because its proposed predicate did not prove canonical scope/closure.
- Complete: **13 equal-input pairs** against the frozen successful pre-speed build on an actual
  16 GiB host. All answers and semantic digests agree. First-answer medians improve by 11–54%
  in the named fixtures; the one 1.4 GB pair improves 21.84 → 10.43 seconds and 1673.9 → 965.8 MiB
  peak RSS. The small-session RSS increase, intermediate slowdown, unchanged-build control and
  declined memory preflight remain explicit in the evidence.
- Complete after speed changes: `build:lite`, **672 package tests** plus dependency boundaries,
  **13 governance tests**, **5 architecture rules / 119 matches**, standalone/local-npm artifact
  execution, all **12 schema definitions**, actual fixture requests/outputs for **10 current CLI
  contracts**, historical v1 rejection, shipped-skill validation and documentation checks.

Current facts and behavior owners: [Architecture](ARCHITECTURE.md), public schemas and
[Agent evidence/diagnostics guide](docs/guide/agent-evidence.md). Execution discipline remains at
[working discipline](docs/contracts/working-discipline.md). Evidence owners:
[discipline learning/validation](docs/research/2026-10-13-working-discipline.md),
[initial project assessment](docs/research/2026-10-13-project-improvement-assessment.md),
[integrated delivery/capacity record](docs/research/2026-10-13-useful-history-capacity.md), and
[read-speed delivery](docs/research/2026-10-14-read-speed.md).

This proves the implemented behavior and named fixture operating envelope. It does not establish
causal/repeated rule adoption, acceptance of the owner's unobserved native failure, the separate
user-owned U1 quality judgment, or arbitrary history capacity on 8/16/64 GiB hosts. Native values,
inventories and semantic state can still grow; semantic context nodes remain eagerly constructed
while discarded tool/system display formatting is skipped for `none`. Whole-file formats remain
expensive, and TUI overlay generations are not certified by bounded rank caches.
Those limits are visible, not hidden prerequisites or newly authorized work. Zero-store,
read-only source access and canonical ownership remain binding. No store, new transport, source
adapter expansion or background job was introduced. The subsequently authorized release changes
delivery status, not those runtime boundaries.

The records below preserve their dated scope and completion claims. They are historical evidence,
not current runtime authority, additional implementation queues or new permission.

## Agent evidence improvement and historical query work

Delivery record: 2026-10-03–2026-10-04. The user approved the agent usability assessment and implementation.
Baseline HEAD is the committed 0.6.0 release; the uncommitted/unreleased statements in the
2026-09-08 record below describe that historical checkpoint, not current release status.

This iteration delivers bounded conversation evidence, full user/reply text search with
delegated identity, process-local detail reuse, explicit read status, concise agent guidance
and fixture-based task journeys. It preserves existing command output fields and canonical
projection semantics. General source pushdown, a daemon/MCP transport, semantic search and
optional context construction remain separate future increments.

- [x] Canonical evidence pages, cursor identity and delegated search projection.
- [x] Runtime masked evidence retention and bounded process-owned detail snapshots.
- [x] Query/shell operations and read identity/status on history JSON.
- [x] Fixture journeys, complete repository gates and extracted artifact verification.
- [x] Documentation and shipped-skill validation.

Validation on 2026-10-04: `build:lite`, all 659 package tests, dependency boundaries,
13 governance tests and architecture rules passed. Extracted standalone and local npm
installations passed the artifact gate, including delegated answer search and one-shot
cursor continuation. The shipped skill passed `quick_validate.py`; all 11 JSON schemas
passed schema validation, with new request/evidence/continuation, SQL, compact and
canonical fixture outputs validated against their contracts.

The fixture journeys demonstrate two scans for latest → read → repeated replies → latest,
and one scan for conversation search → reading the matched turn. They also cover detail
eviction, failed/successful refresh, ambiguous aliases after caching, mixed legacy/evidence
reads, Unicode paging, long-text tail matches, directory scope and read-loss diagnostics.
Review follow-up adds missing-reference regressions for one-shot batches and cold/warm
shells. Exact-target misses fall back to matching reads so valid operations survive;
genuine scan failures still propagate without retry.
`mock-data:validate` still reports the same eight pre-existing missing Gemini scenario
paths; the new agent-evidence files pass layout and sanitization checks.

The independent U1 quality judgment remains user-owned; deterministic fixture checks do not
mark that manual acceptance complete.

## Historical query architecture work plan (2026-09-08)

Updated: 2026-09-08. Owner: Codex in the current task.

This is the single execution checklist for this work. Design notes explain choices; research
reports preserve evidence. Their open questions and experiment lists are not additional committed
tasks. Update this file when completing work or changing scope, instead of appending another
untracked “next step” to a conversation reply.

## Goal and current assessment

Deliver a small, familiar query language over read-only native history, borrowing an existing
syntax/parser without adopting a database engine. Common commands and editable query templates
should share the same logical operations. A query session should reuse prepared data, close
explicitly or on idle expiry, and allow a proven common query to avoid unnecessary interpretation.

**The agreed M0–M3 delivery is complete in the working tree.** The reviewed query frontend,
shared execution, shell lifetime, and one selective Codex latest plan are implemented and validated.
The sanitized reports include the proof, measured benefits and limits, and final acceptance.
Changes have not been committed or released. Universal memory bounds and low-memory deployment
capacity are not established. **The first-use follow-up failed the user-owned U1 trial
on 2026-09-08.** The finite memory correction below is complete. In a subsequent independent
run the user reported that an HTML artifact was delivered, with result quality explicitly
unevaluated and workflow detours still present. U1 acceptance remains with the user.

## Completed foundation — M0

- [x] Inspect current execution and all 16 source capabilities; establish cost observations and
  record their limitations in the [sanitized research reports](docs/research/README.md).
- [x] Share a validated file read plan between estimation and execution, including declared
  companions and SQLite sidecars.
- [x] Reuse unchanged preparation metadata within one attempt, with measured repeated-work savings
  and explicit invalidation.
- [x] Establish a canonical interpretation entry and nonempty full/none/matching regression cases
  for every registered adapter.
- [x] Validate the implementation: 607 package tests, build, dependency and architecture checks,
  and extracted release-artifact execution passed at the M0 checkpoint. See the
  [verification record](docs/research/2026-09-06-canonical-interpretation-seam.md).

M0 is implemented and validated in the working tree; it has not been committed or released.
It can be reviewed and closed independently. Optional detail construction is not an unfinished
requirement of M0. The current `none` path still constructs complete contexts before discarding them.

M2 extended the existing JSON batch and shell entries with the reviewed SQL frontend and idle
expiry. Existing input/output forms remain; their replaced collection selection paths were
removed. No legacy collection executor is retained.

## Delivery milestones — complete

These define the completed first product delivery. Concrete public syntax, field choices, result
format, and interaction behavior were reviewed at M1 before surface implementation.

| ID | Status | Deliverable | Completion condition |
| --- | --- | --- | --- |
| M1 | Approved: direction A and one shared implementation | [Finite query contract](docs/design/2026-09-06-query-contract-v1.md), [parser decision](docs/research/2026-09-06-query-parser-selection.md), and [fixed review oracle](mock_data/fixtures/query-contract/review.json) | The recommended dialect/parser, fields/operators/exclusions, totals/coverage/order/text/null semantics, and idle behavior are specified. The user approved A, requiring observable compatibility through replacement rather than parallel old/new execution mechanisms. |
| M2 | Implemented and validated; uncommitted | [Shared execution and acceptance record](docs/research/2026-09-06-shared-query-execution.md), [user guide](docs/guide/query.md) | Supported query text, bound-parameter templates, and the common commands selected at M1 use the same operations; collection queries reuse the snapshot; explicit close and idle expiry work; current command/JSON behavior remains compatible. |
| M3 | Implemented and validated; uncommitted | [Selective Codex latest and final acceptance](docs/research/2026-09-06-selective-latest.md) | Exact complete-reference parity, conservative fallback and changed-evidence rejection are covered. The larger synthetic fixture avoids 50 of 60 canonical interpretations with a lower elapsed median; inventory still reads every file. Q1–Q8 and final repository/release-artifact gates passed. This delivery stops here. |

M1 compared two candidates and selected `pgsql-ast-parser` 12.0.2. Both parsed all 13 positive
review queries; their isolated imports passed. This verifies parser suitability, not query
execution. The fixed corpus also records 17 rejection inputs, three generated budget cases,
and controlled-clock lifecycle journeys. The implemented shell idle default is 300 seconds, with
zero disabling it. Existing commands retain exact totals; new SQL requests them with `--complete`.

M1 limits parser selection to at most two credible candidates and one decision. It is not an
open-ended survey of SQL, JQ, ESQL, or every possible data-query system. The proposed first syntax
scope is single-collection session/turn reads, public field selection, bounded conditions,
ordering, and limit. Existing detail, ranked search, project/family, and usage operations remain
available without requiring general joins or aggregation in the new language.

M2 can use the complete snapshot as its reference executor. Avoiding detail formatting, creating
a unit cache, or redesigning generation-bound detail is **not a prerequisite for query syntax**.
M2 includes the parser dependency/license closure in the release artifact. SQL passed execution
from both the extracted standalone artifact and the packed local npm installation.
M3 depends on M1's answer and coverage contract, not on those optimizations. It initially targets
Codex and the contract's one-shot latest-sessions SQL template, not universal early pruning
across 16 adapters. Unsupported sources retain the
complete path; their semantic regression coverage remains required.

For M3, counters must distinguish discovery, metadata reads, source decoding, interpretation,
and retained state. An inventory that reads every file cannot be reported as avoided source I/O.
Exact totals, exhaustive diagnostics, ties, split sessions, and delegated eligibility must follow
the M1 contract rather than being silently weakened to enable early stopping.

If the single-source experiment cannot prove correctness or useful avoided work, record a no-go
and bring back the concrete tradeoff. Do not silently count the optimization as complete, try
source after source, or make a general planner the next prerequisite. Shipping a reduced scope
would then require an explicit scope decision.

## Fixed acceptance journeys for M1–M3

M1's linked contract and review oracle supply query text and expected fixture results for these eight cases. These are
the bounded acceptance corpus, not an invitation to add every query feature.

1. Latest ten top-level, nonempty sessions, with canonical recency and deterministic ties.
2. Session selection combining source and a time range, with a result limit.
3. Turn selection combining project identity and a time range; project is not merely cwd.
4. Public field selection and a bound-parameter template, with defined missing-value behavior.
5. Equivalent latest/list command and query requests produce identical ordered rows.
6. Unsupported syntax, invalid fields, and excessive expression complexity fail before scanning.
7. Repeated collection queries use one prepared snapshot; explicit refresh replaces it; failed
   refresh preserves the previous usable snapshot. Existing detail rescans remain explicit.
8. Explicit exit/EOF and idle expiry release session ownership; active queries are not expired.

M3 adds the existing adversarial latest cases to journey 1: misleading mtime, equal activity,
missing metadata, split sessions, empty sessions, delegated parents, changed evidence, and exact
total/diagnostic requests. Each has a complete-reference answer and an expected fallback or work
counter. Timing-dependent tests use controlled clocks; native measurements are not CI fixtures.

## Deferred work — not prerequisites for this delivery

| ID | Item | Reopen only when |
| --- | --- | --- |
| D1 | Optional detail formatting from one semantic result | A separate performance slice is selected with a measured CPU/allocation target. The canonical seam is ready, but the split is not implemented. |
| D2 | General large-unit processing, retained-state budgets, low-memory qualification | A separately scoped capacity target and workload are chosen. Existing guards remain; no arbitrary-history or 4 GiB capacity claim is made by M0–M3. |
| D3 | Version-bound late detail, concurrent refresh generations, cache admission/eviction | A feature needs to reuse detail across changing evidence or retain concurrent generations. Existing late-detail freshness limitations stay documented. |
| D4 | Cross-process reuse, background service, broader query language, optimization across all sources | A concrete workload justifies a new product increment. |
| D5 | Unanchored usage, Claude tool-result error evidence, legacy duplicate edges | A separate semantic correction is selected with independent expected results. Structural parity does not certify these behaviors as correct. |
| D6 | Eight missing Gemini paths in the old scenario manifest | Closed on 2026-11-17: `.gitignore` unanchored `tmp/` had dropped `mock_data/.gemini/tmp/`. Anchored `/tmp/` and restored the eight sanitized Gemini fixture paths matching `scenarios.json`; `mock-data:validate` now passes across all 190 files. |

A deferred item becomes required only if it directly prevents an agreed acceptance journey or is
a regression caused by the new work. State that dependency explicitly; do not promote every
discovered issue into an architecture prerequisite.

## Stopping and reporting

- M0 ends with the verified foundation above. No more foundational refactoring is queued before M1.
- The proposed product delivery ends when M1–M3 meet their conditions. Further improvements go to
  deferred work rather than becoming another automatic phase.
- Each progress report names the milestone, completed acceptance conditions, remaining conditions,
  and any actual blocker. “One more cleanup” is not a new milestone.
- A material scope change must name what it adds, why existing acceptance cannot finish without
  it, and what is removed or deferred. Do not silently expand this checklist.
- Verification belongs to the final code state: run the repository gates after implementation,
  retain sanitized evidence, and report known limitations separately. Commit/release status is
  distinct from implementation and is not implied by a passing build.

M1 is approved and M2 is implemented and validated under the user's explicit compatibility constraint: preserve
command syntax, output, and semantics while replacing the old execution mechanism. SQL,
templates, CLI commands, shell commands, and v2 requests must converge on one logical executor;
remove the replaced selection paths. Independent input/output adapters do not justify duplicated
filtering, ordering, pagination, or a legacy execution fallback. M3 is the final completed milestone.


Final implementation checks: **624 package tests** and dependency boundaries passed (domain 103,
canonical 33, adapters 245, runtime 107, CLI 49, TUI 87). `build:lite` and governance passed
(13 governance tests; 5 rules, 110 rule-file matches). Standalone extraction and local npm
installation both executed SQL and the shipped selective template against complete reference rows.
The final artifact check used the final rebuilt package outputs. Mock-data layout/content checks
passed for all 151 files; full scenario validation still has the original eight missing Gemini
paths tracked in D6. No new milestone or prerequisite has been added. There is no remaining
required implementation work in this delivery; commits, publication, and D1–D6 are not implied.

Review follow-through: the shipped `skills/using-cchistory-lite/SKILL.md` now documents the
SQL/v3 entries, typed templates, coverage/totals and selective-read limits, and shell lifecycle.
Its direct SQL, v3 request and shell SQL/refresh/exit examples passed against sanitized fixtures;
skill format validation passed. Artifact verification now compares both the installed skill file
and `agent skill` output byte-for-byte with the repository source in standalone and npm installs.
This closes the reported release-documentation gap without changing runtime behavior or adding
a new milestone.

## Approved follow-up — first use and memory admission

The user's cold-agent trial exposed a separate, bounded defect slice after M0–M3. A directory
history query must not require a preliminary history scan just to discover the tool, and sample
or exact-reference reads must not escape resource admission. This reopens the relevant part of
D2; it does not promise arbitrary-history capacity or introduce a second query engine.

- [x] F1: Source discovery reads adapter/root metadata only. Explicit `--complete` retains the
  counted source report through the existing scan. Help gives a direct scoped query entry.
- [x] F2: Shell opening, help, invalid requests and exit do not prepare history. The first valid
  read prepares once; refresh publishes only on success; idle expiry still releases ownership.
- [x] F3: Remove the fixed 512 MiB floors, use process-available memory and remaining heap,
  initially accept a launch budget once (failed U1; superseded by G1), and apply resource checks to sample/exact reads. Admit SQLite
  result bytes before retrieving values; budget failures propagate instead of becoming empty data.
- [x] F4: Report observed sessions with unknown directory attribution and read losses alongside
  scoped results. Never widen scope automatically or describe resource refusal as an exact empty result.
- [x] F5: Align shipped skill, help, agent contract and guides; pass fixture-based regressions and
  repository/release gates. Record remaining capacity limits, then close implementation here.
- [ ] U1 (user-owned, manual; latest run delivered an artifact, quality not yet evaluated): An ordinary agent with no task context receives the original
  cclite-only directory-history-to-HTML-timeline request. The user dispatches and evaluates it
  independently. Do not automate this judgment, generate its timeline here, or mark it passed
  based on implementation tests. Evaluation-only restrictions are not new product restrictions.


F1–F5 implementation closed on 2026-09-07. Final `pnpm test` passed **634 package
tests** (domain 103, canonical 33, adapters 247, runtime 110, CLI 54, TUI 87) and
dependency boundaries. `build:lite`, governance (13 tests; 5 rules across 112 matches),
standalone extraction and local npm artifact checks passed. Shipped skill equality,
metadata-only discovery and skill format validation passed. Layout/content validation
passed for all 154 mock files; the same eight pre-existing Gemini scenario paths
remain D6. No new native measurement or low-memory capacity qualification was made.

U1 failed on 2026-09-08: the cold agent hit false tiny-memory refusals, repeatedly
changed resource settings and scope, and still OOMed. The timeline used partial
coverage. The previous F1–F5 tests did not validate macOS signal semantics or the
actual launcher's heap ownership. G1–G3 below corrected that defect; passing their gates does not mark U1 passed.

## Memory correction after failed U1 — finite scope

- [x] G1: Delete adaptive heap/re-exec policy from CLI, TUI and release launchers.
  Preserve Node defaults and explicit flags / NODE_OPTIONS. Use macOS free + inactive
  pages with unknown fallback; retain Linux MemAvailable / known cgroup headroom.
- [x] G2: Distinguish system estimate, remaining heap and limiting resource in errors.
  Remove advice to bypass the guard from routine error/agent guidance. Align the
  contract, shipped skill, guides and sanitized failure report with the one implementation.
- [x] G3: Validate OS-signal regressions, real launcher ownership (default and explicit
  settings, standalone and npm), guard-enabled fixture queries and repository/release gates.
  Record the remaining complete-container estimate limitation; close this correction here.

U1 remains the user-owned manual acceptance after G1–G3. No automatic cold-agent
judgment or timeline generation is part of this task. General container pushdown
and arbitrary-history capacity remain D2, not hidden follow-on implementation.
Changes remain uncommitted and unreleased.

G1–G3 closed on 2026-09-08. `pnpm test` passed **635 package tests** (domain 103,
canonical 33, adapters 247, runtime 111, CLI 54, TUI 87) and production dependency
boundaries. Build, governance (13 tests; 5 rules across 111 matches) and the final
standalone/local-npm artifact checks passed. Actual workspace and release entry
points preserved bare Node's default/explicit heap limits without adaptive children;
fixture SQL reads ran with the guard enabled. Skill validation and shipped-skill
equality passed. Mock layout/content checks passed for 156 files; the same eight
pre-existing Gemini scenario omissions remain D6. `git diff --check` passed.
The [sanitized failure/correction record](docs/research/2026-09-08-macos-memory-ownership.md)
includes aggregate local OS observations, the wrong initial assumption and remaining
capacity limits. No native full-query success or U1 acceptance is claimed.

## Independent-trial reassessment and 3.6 GiB observation — complete

The latest user report establishes artifact delivery; it does not establish complete
coverage or explain the SQL fallback. The skill's evaluation-specific timeline
workflow and alias example were removed. Runtime behavior was not specialized for
that task. Skill validation and standalone/local-npm shipped-skill checks passed.

A bounded Linux cgroup experiment used 3.6 GiB total hard memory, no swap and normal
Node/guard settings. Four distinct 2000-turn light reads succeeded with zero projection
issues; a full read was refused before parsing. The actual CLI's two-page SQL batch
reached all 2000 unique turns. Workload definitions, observed RSS (125.5–1018.4 MiB
for successful reads), guard refusal and limitations are in the
[capacity report](docs/research/2026-09-08-2000-turn-memory-capacity.md).
This qualifies those observations only. General D2 capacity work is not started by
this investigation, and U1 quality acceptance is not inferred from its results.
