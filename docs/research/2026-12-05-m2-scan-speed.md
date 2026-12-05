---
doc_type: evidence
status: current
authority: evidence
last_reconciled: 2026-12-05
---

# M2 zero-store scan speed benchmarks and profiling

Baseline commit: `adc85df` (M1). Runtime: Node.js `v22.23.5` on Apple Silicon macOS.
Each scenario was measured across 3 isolated child processes (`scanLiteHistory` with `safeMode: true`)
and reported as the median scan duration (`scan_elapsed_ms`), peak process RSS (`maxRSS`), and
retained V8 heap (`heapUsed`).

## Hot-path profile findings

V8 CPU profiling on a 65 MiB / 512-turn Codex JSONL corpus with 128 KiB tool outputs showed:

- **63.6%** of total CPU time was spent inside a case-insensitive Unicode alternation regex
  (`/\b(?:Process exited with code|Exit code:?|exit_code"?\s*:\s*)\s*(-?\d+)\b/iu`) scanning large
  tool output bodies in both `codex/runtime.ts` and `canonical/src/tool-call-summary.ts`.
- Adding an ASCII literal pre-check (`/exit/i`) and switching the pure-ASCII matcher to `/i` cut
  512 × 128 KiB evaluations from `568.3 ms` to `13.4 ms` (`42.4×`).
- Replacing per-call template cloning and `new RegExp()` recompilation in `domain/src/masks.ts`
  with static per-context precompiled templates and replacing full-output `split()` / `trimStart()`
  scans in `tool-call-summary.ts` with O(1) prefix scans removed the remaining per-message overhead.
- Implementing D1 (`contextBuildMode: "summary_only" | "evidence_only" | "full"` in
  `canonical/src/turn-context-builder.ts`) skips `TurnContextProjection` allocation, assistant
  masking, SHA-1 node IDs, and tool-call projections during `contextMode: "none"` reads while
  preserving exact 21-adapter canonical parity.

## Before vs. after benchmarks

### Corpus 1 — Heavy full-scan corpus (`130.6 MiB`, 16 Codex sessions, 1,024 turns, 128 KiB tool outputs)

| Workload | M1 (`adc85df`) scan | M2 scan | Speedup | M2 retained heap | Usage digest match |
| --- | ---: | ---: | ---: | ---: | :---: |
| `summary_none` (`stats` / `ls`) | `4,050.8 ms` | `675.7–717.6 ms` | **5.6×–6.0×** | `46.0–102.1 MiB` | exact (`2f82f63d33d6f760`) |
| `evidence_none` (`search`) | `4,091.1 ms` | `608.4–649.4 ms` | **6.3×–6.7×** | `104.8–107.9 MiB` | exact (`2f82f63d33d6f760`) |
| `full` (`export` / detail) | `4,153.9 ms` | `762.6–773.7 ms` | **5.4×** | `170.2–171.9 MiB` | exact (`2f82f63d33d6f760`) |

### Corpus 2 — Windowed archive corpus (`50.4 MiB`, 120 archived sessions 30–150d old + 4 recent sessions within 2d)

| Run (`stats --since 7d`) | Scan duration | Peak RSS | Retained heap | Sessions read | Read status | Usage digest |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| M1 baseline (unpruned) | `1,795.3 ms` | `179.0 MiB` | `52.3 MiB` | 124 (992 turns) | `no_known_gaps` | — |
| M2 unpruned (D1 + regex only) | `637.0 ms` | `175.1 MiB` | `61.3 MiB` | 124 (992 turns) | `no_known_gaps` | `28915bcb8cab9838` |
| M2 pruned (`activityAfterMs`) | `153.3 ms` | `148.9 MiB` | `23.6 MiB` | 4 (32 turns) | `unverified` (`observed_diagnostics`) | `28915bcb8cab9838` |

Speedup on Corpus 2: **11.7×** faster than M1 (`4.2×` faster than M2 unpruned) with `-30.1 MiB`
peak RSS and `-61.5%` retained heap.

## Conservative pruning guarantees

Time-window archive pruning in [time-window-pruning.ts](../../packages/source-adapters/src/core/time-window-pruning.ts)
and [time-window-plan.ts](../../packages/live-runtime/src/time-window-plan.ts) skips a plain-text
JSONL session family only when:

1. Every file in the connected session family (including `forkParentKey`, `relatedSessionRefs`,
   Kimi sibling files, and declared companions) has OS `mtime` strictly older than
   `activityAfterMs - 36 h`.
2. Every file in that family also has a verified parsed content tail timestamp (last 64 KiB, up to
   8 trailing JSON lines) strictly older than `activityAfterMs - 36 h`.
3. Compressed `.jsonl.zst`, SQLite containers, whole-file JSON sources, malformed tails, and
   uncertain metadata conservatively fall back to keeping the file.
4. Pruned file versions are registered in `selectionEvidence`; if any pruned file mutates mid-scan,
   `SourceFileReadPlanChangedError` automatically triggers a full unpruned re-read.
5. CLI `stats` disables pruning whenever `--project`, `--session`, or `--pricing` + implicit week
   presets are supplied so zero-usage project resolution and custom week boundaries stay exact.
