# CC History Lite

English | [中文](README_CN.md)

Browse, search, and audit your local coding-agent history across 23 tools — Claude Code, Codex,
Cursor, Cline, Roo Code, Antigravity, Gemini CLI, OpenCode, and more — directly from their native
files on disk.

CLI, TUI, and one-way offline HTML reports. **Zero persistent store.** Read-only against native
sources. Runs on a laptop, over SSH, or as a structured JSON/SQL subprocess for another agent.

Need a persistent SQLite archive (surviving upstream 30-day log cleanup), manual project triage,
and a local Web UI? See the full edition: [`aaaAlexanderaaa/cchistory`](https://github.com/aaaAlexanderaaa/cchistory).

Published on npm as [`@cchistory/lite`](https://www.npmjs.com/package/@cchistory/lite) (requires
Node.js >= 22).

## Quick start

```bash
npx @cchistory/lite tui                               # Browse & search interactively
npx @cchistory/lite stats --calendar                  # Terminal cost, cache & 53-week calendar
npx @cchistory/lite report annual-report.html         # Offline HTML annual briefing (zh default; --lang en)
npx @cchistory/lite search "retry backoff" --json     # Structured recall for scripts or agents
```

Install globally (`npm install -g @cchistory/lite`) to put `cchistory-lite` and
`cchistory-lite-tui` on `PATH`.

---

## 1. Browse, search, and resume across 23 coding agents

Read every installed agent's native history in one view without copying or indexing files into a
separate database. Delegated subagent sessions stay linked under their parent session, and turn
details include native resume commands where supported.

```bash
npx @cchistory/lite tui                                   # Interactive project -> session -> turn browser
npx @cchistory/lite latest sessions 10                    # Recent work across sources (ideal over SSH)
npx @cchistory/lite search "retry backoff" --source codex # Full conversation search (prompts + replies)
npx @cchistory/lite show session sess:codex:...           # Inspect turns, tool summaries, and resume command
```

CLI `search`, `latest` and `shell` default to the current directory. Pass `--dir /path/to/project` for another project, or `--no-dir` only when you intend a machine-wide read.

CLI `search` checks titles, user prompts, and assistant replies by default (`--prompts-only` limits
matching to titles and prompts; `--group-by message` lists every matching turn/message inside long
sessions).

![CC History Lite TUI browsing projects, turns, resume commands, and delegated sessions](docs/assets/tui-browse.png)

---

## 2. Audit token spend, prompt caching, and export an offline HTML annual report

Understand where tokens and money actually go across tools, models, projects, roles (`main` vs
`subagent`), and machines — using a bundled offline pricing catalog (2,565+ models), rule-based
quota multipliers, and call-level prompt-cache diagnostics.

### Terminal stats, calendar micro-treemap, and call waterfall

```bash
npx @cchistory/lite stats --since 30d --quota 150         # Spend mix, cache hit rate, anomalies & quota pace
npx @cchistory/lite stats --calendar                      # 53-week proportional brick-wall calendar (or TUI `C`)
npx @cchistory/lite trace sess:codex:...                  # Per-call waterfall & causal tool/error breakdown
```

Combine usage across multiple workstations or rotated backup directories without shipping
transcripts:

```bash
# On each workstation or backup archive (prompt-free JSON or .json.gz)
npx @cchistory/lite stats --since year --host-id linux-build-01 --export-digest linux-build-01.usage.json.gz

# On your main machine, merge digests in memory and explore in TUI or CLI
npx @cchistory/lite tui --stats --calendar --digest ./digests --since year
```

![CC History Lite TUI 53-week calendar micro-treemap with source shares and cache savings](docs/assets/tui-calendar.png)

### Self-contained offline HTML annual & audit report

Export a single standalone HTML file for big-screen reading or sharing. The report bundles its own
CSS, inline SVG charts, and interactive Focus+Context filtering with **no external CDNs, no network
requests, and no server**. It is strictly **prompt-free and path-free** by default (add
`--anonymize` to replace project and host names with `Project A/B/...` and `Host 1/2/...`).

```bash
npx @cchistory/lite report                                # Default: 365-day Chinese report (--lang zh)
npx @cchistory/lite report annual-en.html --lang en       # English edition
npx @cchistory/lite report audit.html --with-inventory --anonymize --digest ./digests
```

![Offline single-file HTML annual report in English showing KPI cards and 53-week activity wall](docs/assets/report-annual-en.png)

<details>
<summary>Preview default Chinese edition (<code>--lang zh</code>)</summary>

![Offline single-file HTML annual report in Chinese showing KPI cards and 53-week activity wall](docs/assets/report-annual-zh.png)

</details>

---

## 3. Audit local agent configs & give AI agents structured history recall

### Read-only agent, MCP, and multi-host Git inventory

Inspect which MCP servers, rules, skills, plugins, and startup instructions each coding agent loads
— with credentials and query secrets redacted before output — and reconcile Git repositories across
machines offline:

```bash
npx @cchistory/lite inventory --dir .                     # Redacted MCP/rules/skills + 30-day activity correlation
npx @cchistory/lite ls projects --with-git --envelope --host-id laptop-a > laptop-a.projects.json
npx @cchistory/lite merge-projects laptop-a.projects.json workstation-b.projects.json
```

### Agent-native JSON, persistent shell, and finite SQL

Other coding agents can query past decisions with bounded evidence reads, stable citations, and
explicit `read_status` coverage metadata (bundled agent instructions:
[`skills/using-cchistory-lite/SKILL.md`](skills/using-cchistory-lite/SKILL.md)):

```bash
npx @cchistory/lite agent                                 # Self-describing CLI contract & JSON schemas
npx @cchistory/lite query --sql "SELECT id, title, last_message_at FROM sessions WHERE is_top_level = TRUE ORDER BY last_message_at DESC NULLS LAST LIMIT 10" --json
```

For multi-step recall in one in-memory snapshot, open `cchistory-lite shell --dir /path/to/project --json`:

```json
{"kind":"search","query":"retry backoff","content":"conversation"}
{"kind":"read","turn_ref":"<turn_id from a result>","max_chars":8000}
{"kind":"exit"}
```

For a long reply, pass the result’s `anchor` (or `last_anchor`) as `read.anchor` with
`session_ref` set to `matched_session_id` to read from the match through later corrections.
Use `trace --no-turns` or `"include_turns":false` to skip the separate prompt-preview table.

See the [agent evidence guide](docs/guide/agent-evidence.md) for paging, citations, and snapshot
lifetime, and [`docs/guide/query.md`](docs/guide/query.md) for finite SQL and bound templates.

---

## How Lite compares

| | **Lite** | [Omnilogue](https://github.com/jhlee0409/omnilogue) | [cass](https://github.com/Dicklesworthstone/coding_agent_session_search) | [ccusage](https://github.com/ryoppippi/ccusage) |
| --- | :---: | :---: | :---: | :---: |
| CLI | ✓ | — | ✓ | ✓ (usage) |
| TUI | ✓ | — | ✓ | — |
| Desktop / Web server | — | ✓ | — | — |
| Offline HTML report | ✓ | — | — | — |
| SSH / no display | ✓ | Web server | ✓ | ✓ |
| Agent `--json` / SQL | `--json` + SQL | — | `--json` | `--json` |
| Own database | **0** | 0 | SQLite index | 0 |
| Semantic search | — | — | ✓ | — |
| Sources | **23** | 25+ | 30+ | 15+ |
| Search pays | every scan | GUI cache | disk index | usage scan |

*Omnilogue was formerly published as Claude Code History Viewer (CCHV).*

---

## Supported sources

Lite scans every registered adapter whose default root exists on the machine. Reference any adapter
by its slot id (`--source <slot>`), or point it at a custom path or backup directory with
`--source-root <slot>=<path>` (repeatable).

| Slot | Tool | Default root | Tier |
| --- | --- | --- | --- |
| `codex` | Codex | `sessions` and `archived_sessions` under `CODEX_HOME` or `~/.codex`, plus hidden `~/.codex*` profile homes under `$HOME` (`.jsonl.zst` requires Node 22.15+) | stable |
| `claude_code` | Claude Code | `~/.claude/projects` | stable |
| `factory_droid` | Factory Droid | `~/.factory/sessions` | stable |
| `amp` | AMP | `~/.local/share/amp/threads` | stable |
| `cursor` | Cursor | `~/.cursor/projects`, platform Cursor `User` dir, `~/.cursor/chats` | stable |
| `cursor_agent` | Cursor Agent | `~/.cursor/projects` | experimental |
| `antigravity` | Antigravity | App, CLI, IDE and Insiders homes under `~/.gemini`, platform Antigravity `User` dir, and native agy profiles in T3 Code and Cindy. Reads conversation and summary databases, brain artifacts and `transcript_full.jsonl`. | stable |
| `gemini` | Gemini CLI | `~/.gemini/tmp/*/chats/**/*.json[l]`, project markers and registry; `GEMINI_CLI_HOME` overrides the parent of `.gemini` | stable |
| `openclaw` | OpenClaw | `~/.openclaw/agents` | stable |
| `opencode` | OpenCode | `~/.local/share/opencode` (SQLite), `~/.local/share/opencode/storage` (legacy JSON) | stable |
| `codebuddy` | CodeBuddy | `~/.codebuddy` | stable |
| `lobechat` | LobeChat | `~/.config/lobehub-storage` | experimental |
| `accio` | Accio Work | `~/.accio/accounts/<id>/agents` | experimental |
| `zcode` | ZCode | `~/.zcode` | experimental |
| `kimi` | Kimi Code | `$KIMI_CODE_HOME` or `~/.kimi-code`, plus Kimi Work’s embedded Daimon homes in the default or configured share directory | experimental |
| `grok` | Grok CLI | `~/.grok/sessions` or `$GROK_HOME/sessions`. Reads chat history and independent per-model usage in `updates.jsonl`. | experimental |
| `grok_bot` | Grok Bot | `~/agent-data`, `~/sand-data` | experimental |
| `deepseek_harness` | DeepSeek Harness | `$DSH_HOME/sessions`, `~/.dsh/sessions` | experimental |
| `hermes` | Hermes Agent | `$HERMES_HOME/state.db`, `~/.hermes`, `%LOCALAPPDATA%/hermes` (profiles under `profiles/*`) | experimental |
| `pi` | Pi | `~/.pi/agent/sessions`, `$PI_CODING_AGENT_DIR/sessions`, and configured session directories | experimental |
| `oh_my_pi` | Oh My Pi | `~/.omp/agent/sessions`, `profiles/*/agent/sessions` and `$XDG_DATA_HOME/omp/sessions` | experimental |
| `cline` | Cline | VS Code / fork `globalStorage/saoudrizwan.claude-dev` (`Code`, `Code - Insiders`, `Cursor`, `Windsurf`, `VSCodium`), `$CLINE_DATA_DIR`, `$CLINE_DIR/data`, `~/.cline/data` | experimental |
| `roo_code` | Roo Code | VS Code / fork `globalStorage/rooveterinaryinc.roo-cline` (`Code`, `Code - Insiders`, `Cursor`, `Windsurf`, `VSCodium`), plus `~/.vscode-mock/global-storage` when `tasks/` exists | experimental |

Point an adapter at another directory with `--source-root <slot>=<path>`, for example
`--source-root claude_code=/mnt/history/.claude/projects`.

<details>
<summary>Per-adapter format notes, SQLite fallbacks, and delegation details</summary>

- **`cursor` & `cursor_agent`**: `cursor` merges Agent CLI transcripts with composer/chat-store
  evidence when they share a native agent id. `cursor_agent` is opt-in (`--source cursor_agent`) so
  a default scan avoids emitting those transcripts twice.
- **`antigravity` & `gemini`**: `antigravity` reads SQLite conversations and independent model-call
  usage directly (verified against 2.32.1), covering cache reads/writes, output (including
  reasoning), assistant-only delegated work, and mixed-model turns (`stats --by model` assigns each
  call to its recorded model; overview/source/project/day rollups count each user turn once). The
  `agy` CLI and newer IDE roots share the same reader (core protobuf fields checked against `agy`
  1.5.20; legacy encrypted `.pb` histories use the local language server while the app runs).
  `gemini` reads both legacy JSON and current JSONL, replaying updates before projecting messages
  and nested subagents. See
  [Google CLI storage investigation](docs/research/2026-12-01-google-cli-storage.md).
- **`opencode`**: Reads current SQLite (`session_v2`/`session_message`/`session_part`), pre-split
  v2, 1.2-era SQLite, and legacy `storage/{session,message,part}` JSON. When both exist, SQLite is
  read first and a leftover JSON session is skipped only when the store carries the same native
  session id. Session `parent_id` links delegated children.
- **`deepseek_harness`**: Reads the current `session.vN.jsonl` or `.jsonl.zstd` generation (v4).
  Concatenated Zstandard frames decode in-process; truncated trailing frames retain complete
  predecessors with a read diagnostic. Injected harness context stays collapsed, tagged fork-seed
  prefixes stay on the parent, and `subagent/catalog` links delegated children.
- **`hermes`**: Reads `state.db` and `profiles/<name>/state.db` read-only. Active rows become
  conversation evidence while hidden/rewound rows and `hidden = 1` bot/cron sessions are omitted;
  reasoning stays collapsed; `_delegate_from` links delegated children while
  `_branched_from`/`_reset_from` stay top-level. Session/model aggregates report `session`
  granularity in `trace`.
- **`pi` & `oh_my_pi`**: Share the Pi-family JSONL tree reader and project only the active branch
  (`activeLeafId` or last entry back to root), preserving per-call usage, collapsed thinking, tool
  calls/results, and independent compaction/branch-summary usage. Copied fork histories deduplicate
  entries inherited from a resolvable `parentSession`; Oh My Pi links task children via
  `parentSession` + `taskPromptCacheKey`. A marker-less `PI_CODING_AGENT_DIR` is claimed only when
  one product's default root exists and the other's lacks it.
- **`grok_bot`**: Prefers sidebar-agent `store.db` (including WAL commits) over duplicate
  `agent-transcripts` JSONL once conversation evidence is parsed; empty or unreadable stores fall
  back to JSONL. Titles prefer `profile.json`, then `SAND_AGENT_PROFILE_UPDATE`, then the first real
  user message (masked before truncation).
- **`cline` & `roo_code`**: Share the read-only Cline-family task reader over `tasks/<taskId>/`
  (never walking shadow `checkpoints/`), pairing `ui_messages.json` (with read-only
  `claude_messages.json` and `api_conversation_history.json` fallbacks) against sibling task
  metadata and `<environment_details>`. Cline keeps exclusive `tokensIn` (guarding OpenAI-compatible
  cached-input double counting) plus `deleted_api_reqs`/`subagent_usage`; Roo Code normalizes
  post-`v3.29.5` cache-inclusive `tokensIn`, records `condense_context` cost, and links Boomerang
  `parentTaskId` subtasks as delegated children. See
  [Cline and Roo Code storage qualification](docs/research/2026-12-05-cline-roocode-storage.md).

</details>

---

## Live reads, zero-store guarantees, and memory

Lite never creates `~/.cchistory`, `cchistory.sqlite`, or any persistent store, and opens native
SQLite sources read-only (`readOnly: true`). Other agents can keep writing while Lite reads: JSONL
appends and SQLite WAL commits are normal, changed selection evidence falls back to a standard read,
and unreadable or oversized inputs emit diagnostics alongside the rest of the snapshot. Pass
`--diagnostics` on CLI history reads or `shell` for structured progress, budget, and format-drift
events on stderr while keeping stdout clean.

The CLI and TUI automatically grow Node's default heap when system memory allows, leaving half that
headroom for other applications. Preflight estimates warn rather than aborting a scan, while
per-read memory checks and the pressure watchdog remain active. Explicit
`NODE_OPTIONS='--max-old-space-size=8192'` selects an 8 GiB ceiling with those guards still on.

## More

- Full CLI recipes, flags, pricing calibration, digests, and from-source build: [`docs/guide/lite.md`](docs/guide/lite.md)
- Agent integration guide and bundled skill: [`docs/guide/for-agents.md`](docs/guide/for-agents.md) · [`skills/using-cchistory-lite/SKILL.md`](skills/using-cchistory-lite/SKILL.md)
- Bounded evidence retrieval and message-grouped search: [`docs/guide/agent-evidence.md`](docs/guide/agent-evidence.md)
- Finite SQL, bound templates, and shell lifetime: [`docs/guide/query.md`](docs/guide/query.md)
- Offline HTML report visual & accessibility specification: [`docs/design/DESIGN.md`](docs/design/DESIGN.md)
- Architecture and dependency boundaries: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- Empirical constants and heuristics registry: [`docs/contracts/empirical-constants.md`](docs/contracts/empirical-constants.md)
- Releases: [`RELEASING.md`](RELEASING.md)

MIT — see [LICENSE](LICENSE).
