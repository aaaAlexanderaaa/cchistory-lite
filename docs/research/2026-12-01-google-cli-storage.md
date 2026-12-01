---
doc_type: research
status: current
authority: informative
implementation: implemented
verification_status: partial
last_reconciled: 2026-12-01
---

# Gemini and Antigravity CLI storage

The requested repair prioritizes the current agy CLI while preserving existing Antigravity
app decoding. Gemini remains a compatibility source. The owner request and refinement are
recorded verbatim in [PLAN.md](../../PLAN.md).

## Native stores and observed gaps

| Producer | Native history | Metadata and other files | Lite gap before this repair |
| --- | --- | --- | --- |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl`; legacy `.json`; child logs under `chats/<parent-session-id>/<child-id>.jsonl` | `projects.json`, `tmp/<project>/.project_root`, `history/<project>/.project_root`; `logs.json` is a prompt log and `checkpoint-*.json` is a saved checkpoint | Only `.json` matched; JSONL replay and native token field translation were absent |
| Antigravity app | `~/.gemini/antigravity/conversations/<id>.db` plus `conversation_summaries.db` | Brain artifacts and platform `Antigravity/User` state; older `.pb` conversations can use the existing live app reader | Existing SQLite/protobuf decoder already handles the inspected core fields |
| agy CLI | `~/.gemini/antigravity-cli/conversations/<id>.db` plus `conversation_summaries.db` | Settings, caches, prompt history and logs share the root but are not independent transcripts | Default discovery and supplemental scanning omitted this root |
| Antigravity IDE | `~/.gemini/antigravity-ide/conversations/<id>.db` where this newer root is used | Same store family; older installations retain `antigravity` | This root was also omitted |

Gemini's `GEMINI_CLI_HOME` replaces the home directory containing `.gemini`, not the
`.gemini` directory itself. Lite now observes that override. Explicit Lite source roots remain
available for relocated stores. Antigravity app/CLI/IDE remain one existing `antigravity`
source family; Gemini retains its own `gemini` identity.

## Producer evidence

The official [installation guide](https://antigravity.google/docs/getting-started/) and
[conversation guide](https://antigravity.google/docs/cli/conversations/) describe agy installation,
workspace scoping and resume behavior. The official Linux amd64 updater manifest returned
**1.5.20** on 2026-12-01. Its downloaded archive passed the advertised SHA-512 check:

```text
18f3e9fde2aa605762b1b0950915fa6675ec19c2fbc207119ef20b1e8ff02ff6a85e5c7b90e3db44004127dc32bd0b5da717284624d339b7c559a143a30f2f4c
```

`agy --version`, `agy --help` and `agy conversations list --help` ran successfully without an
account. The binary contains the native root name, summary schema tags, SQLite trajectory
table names and serialized protobuf descriptors. Reading those descriptors verified:

- `gemini_coder.Step`: user input field 19, planner response 20, notification 94;
  corresponding step enum values 14, 15 and 82.
- `CortexStepUserInput.user_response` field 2; planner `response` 1 and
  `modified_response` 8; notification content 2.
- `CortexTrajectoryMetadata`: workspace 1, creation time 2, parent conversation 5,
  workspace URIs 7, subagent spec 8, agent script 4 and nesting depth 17.
- `CortexStepGeneratorMetadata`: chat model 1, step indices 2 and execution ID 4.
  Chat model usage is field 4 and response model is field 19.
- `ModelUsageStats`: input 2, output 3, cache write 4, cache read 5, thinking output 9
  and response output 10. These match the existing decoder.

The reference [agy-reader SQLite reader](https://github.com/mjacobs/agy-reader/blob/b80d5d6e60a6ee03d408785494979173102a1fd0/internal/completeness/sqlite.go)
independently describes `trajectory_meta`, `steps`, `gen_metadata` and
`trajectory_metadata_blob`, with `step_format = 0`. No reference implementation was copied.
The new sanitized agy SQL fixtures encode the verified fields; the production SQLite decoder
and existing app live reader were left unchanged.

Gemini producer inspection is pinned to
[`60f8082b14ffa7f10b608270232f3f57b5abbec8`](https://github.com/google-gemini/gemini-cli/tree/60f8082b14ffa7f10b608270232f3f57b5abbec8):
`packages/core/src/services/chatRecordingService.ts`, `chatRecordingTypes.ts`,
`config/storage.ts` and `utils/paths.ts`. These establish append/update semantics,
native token names, child paths and home overrides. Its migration appends `l` to a legacy
`.json` filename and leaves the old file in place; Lite selects that exact JSONL sibling.

## Implemented behavior and evidence limits

Gemini replay replaces repeated message IDs in place, applies `$set` metadata/checkpoint
updates, removes a rewind target and its suffix, and applies `$patch` content/tool-result,
removal and ordering updates. Native `info`, `warning` and `error` records remain system
evidence. Token input excludes cached tokens after translation; output includes thinking.
Saved checkpoints and superseded JSON copies do not create extra sessions or usage.
Malformed/unknown records produce loss diagnostics. Empty and assistant-only sessions remain
addressable, and children retain their own turns and usage.

Antigravity discovery scans the existing app roots and every present CLI/IDE sibling.
An uninstalled sibling is not treated as a missing history root. Reads continue to open
SQLite with `readOnly: true`, including committed WAL data. No daemon startup, login,
history migration or sidecar export is introduced.

Regressions cover agy-only discovery, app/CLI/IDE coexistence, unchanged app session rows and
totals, source-byte preservation, Gemini replay and migration overlap, full-ID targeted reads,
delegated search, assistant-only usage, empty sessions and malformed input. Existing app
SQLite/live/brain tests remain the regression baseline. The fixture matrix also includes
current Gemini logs alongside legacy JSON.

The 2026-12-01 validation passed all 981 package tests, 4 catalog tests, dependency boundaries,
the production build, governance, fixture validation (234 files) and the standalone/npm release
artifact checks. The built CLI also completed search/read/trace on the agy fixture (3 messages,
170 tokens, no projection issues, identical source bytes and directory contents) and Gemini
fixtures (correct child search, replayed messages and separate model-call usage).

The available host had no agy conversation store or Gemini chat corpus. The owner has no
account for generating agy sessions. Evidence therefore establishes official binary schema
compatibility and fixture execution, not a logged-in agy session capture or the owner's
original machine reproduction. Existing encrypted app-history support is unchanged;
this repair does not add offline decoding for legacy encrypted agy `.pb` files.
