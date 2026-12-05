# Cline and Roo Code native storage qualification

- **Date**: 2026-12-05
- **Scope**: M3 high-demand adapter coverage (`cline` and `roo_code` registered as `experimental` slots sharing `packages/source-adapters/src/platforms/cline-family/`).
- **Upstream references**:
  - `cline/cline` (`saoudrizwan.claude-dev`: `v3.45.0`, `v3.58.0`, `main`; `apps/vscode/src/core/storage/disk.ts`, `apps/vscode/src/sdk/legacy-state-reader.ts`, `apps/vscode/src/shared/ExtensionMessage.ts`, `apps/vscode/src/shared/HistoryItem.ts`, `apps/vscode/src/shared/getApiMetrics.ts`, `apps/vscode/src/core/context/context-tracking/ContextTrackerTypes.ts`, issues `#6183`, `#7742`, `#11037`).
  - `RooCodeInc/Roo-Code` (`rooveterinaryinc.roo-cline`: `v3.29.5` commit `416fa5727e`, `v3.49.0` commit `b598efb4`, `v3.53.0`; `packages/types/src/message.ts`, `packages/types/src/history.ts`, `src/core/task/Task.ts`, `src/core/task-persistence/TaskHistoryStore.ts`, `src/core/environment/getEnvironmentDetails.ts`, `src/core/webview/ClineProvider.ts`).
  - `junhoyeo/tokscale` (`crates/tokscale-core/src/sessions/cline.rs`, `roocode.rs`).

## Storage roots and layout

Both Cline and Roo Code store task directories under VS Code's lowercased extension `globalStorage` path across VS Code and forks (`Code`, `Code - Insiders`, `Cursor`, `Windsurf`, `VSCodium`), plus Linux Remote (`~/.vscode-server/data/User/globalStorage/...`):

- **Cline**: `globalStorage/saoudrizwan.claude-dev/` plus standalone CLI/JetBrains storage at `$CLINE_DATA_DIR`, `$CLINE_DIR/data`, or `~/.cline/data`.
- **Roo Code**: `globalStorage/rooveterinaryinc.roo-cline/`, custom `customStoragePath` via `--source-root`, and Roo CLI (`~/.vscode-mock/global-storage`, admitted by default only when its `tasks/` directory exists).

Each storage root holds `tasks/<taskId>/` alongside `checkpoints/` (a shadow Git tree). `getSourceRoots` scans only the `tasks/` subtree so `checkpoints/` is never walked. When multiple editors or CLI roots exist on one host, supplemental root discovery scans sibling roots unless an explicit `--source-root` is passed, and duplicate task copies with the same `taskId` are deduplicated once per task (keeping identical checksums once and preferring the richer/newer copy when copies diverge).

## Shared format versus explicit branch points

Cline and Roo Code share `tasks/<taskId>/{ui_messages.json, api_conversation_history.json, task_metadata.json}` and the `ClineMessage` / `api_req_started` envelope. One primary file is selected per task directory (`ui_messages.json` → read-only legacy `claude_messages.json` → fallback `api_conversation_history.json`) so paired UI and API files are never double-projected, and sibling files are read under the shared `SourceReadBudget`.

Six verified producer differences govern the shared `cline-family/` reader:

1. **Task index and workspace**: Cline reads optional `state/taskHistory.json` (`cwdOnTaskInitialization`) and falls back to `<environment_details>` in `api_conversation_history.json` (including multi-root `# Workspace Roots` → `Primary: <name>` resolution). Roo Code reads per-task `history_item.json` (`workspace`, since `v3.49.0`) and falls back to `<environment_details>` (`# Current Workspace Directory (<cwd>) Files`).
2. **Initial user prompt and interactive replies**: Classic Cline (`v3.45`) writes the initial prompt as index-0 `say: "text"` (without `say: "task"`), whereas newer Cline and Roo Code write `say: "task"`. In-place `ask: "followup"` / `ask: "plan_mode_respond"` selections populate JSON `selected` without adding a separate `say: "user_feedback"` message, so both the assistant prompt and the selected user reply are emitted in sequence. Legacy trailing `HAS_CHANGES` markers on `completion_result` are stripped, and duplicate `ask: "completion_result"` confirmation slots are suppressed.
3. **Model timeline**: Cline resolves per-call models from `ClineMessage.modelInfo` → `task_metadata.json` `model_usage` change-point timeline (allowing a `10 s` forward clock-skew window for initial writes) → `api_conversation_history.json` `modelInfo` → `taskHistory.json.modelId`. Roo Code lacks `model_usage` in `task_metadata.json` and writes `<environment_details><model>...</model>` per turn inside `api_conversation_history.json`; aligning by message timestamp / `conversationHistoryIndex` / call ordinal attributes mid-task model switches accurately instead of applying the final model to every call.
4. **Token and cache normalization**:
   - **Cline**: Classic `ui_messages.json` stores exclusive `tokensIn` (total input = `tokensIn + cacheReads + cacheWrites`), except the OpenAI-compatible handler (`providerId === "openai"`) writes raw `prompt_tokens` inclusive of `cached_tokens` (`cline/cline#11037`). When `providerId === "openai"` and `cacheReads > 0` (`tokensIn >= cacheReads`), `cacheReads` is subtracted from `tokensIn` to avoid double counting. Legacy `api_req_started` + `api_req_finished` pairs are merged; `deleted_api_reqs` and `subagent_usage` emit independent per-call usage events.
   - **Roo Code**: Beginning with `v3.29.5` (`2025-11-01`, `ROO_CODE_GROSS_INPUT_FROM_MS`), Roo unified Anthropic and OpenAI `tokensIn` to include `cacheReads + cacheWrites`. For calls at or after `2025-11-01T00:00:00Z` (or any earlier OpenAI-protocol call), canonical uncached input is `max(0, tokensIn - cacheReads - cacheWrites)`. Pre-`v3.29.5` Anthropic calls keep exclusive `tokensIn`. `condense_context` emits a collapsed compaction boundary plus an independent cost-only usage event when `contextCondense.cost > 0`.
5. **Boomerang subtask delegation**: Roo Code persists `parentTaskId` (often without `rootTaskId` due to stack removal during delegation) in `history_item.json`. Child tasks emit `session_relation` (`parent_uuid: parentTaskId`, `is_sidechain: true`, `relation_source: "roo_code_parent_task"`) and `execution_role: "subagent"`, appearing under the parent as `delegated_session` related work while remaining addressable and retained on targeted parent reads.
6. **Documented boundary**: Newer Cline SDK sessions under `~/.cline/data/sessions/<sessionId>/<sessionId>.messages.json` use a separate `MessageWithMetadata` format and are left out of scope until real versioned SDK captures are qualified; they are not matched or guessed by the `tasks/` reader.

## Fixture verification

Sanitized corpora under `mock_data/fixtures/cline/` (modern v3.58+ task + classic v3.45 multi-root task) and `mock_data/fixtures/roo-code/` (post-v3.29.5 parent + delegated Boomerang child + pre-v3.29.5 legacy Anthropic task) are included in both the `source-adapters` test suite and the 23-adapter `live-runtime` projection and D1 parity matrices, with zero `projectionIssues` and zero `formatDriftWarnings`. Both adapters remain `experimental` until qualified against real-world captures under the stable validation manifest.
