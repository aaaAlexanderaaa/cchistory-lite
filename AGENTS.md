# Working in this repository

CC History Lite is a read-only pipeline: native agent history on disk in, canonical snapshot in
memory out. Everything below follows from that.

## Outcome, judgment, and execution

Working discipline is aligned with `template-project` (`discipline_version = "2026.11"`). Core
packages, public schemas, `stable` adapters, and CLI/TUI surfaces are at **`stable` (`1 -> N`)**
maturity; `tier: experimental` adapters and exploratory slices stay lightweight inside the
invariants and projection contract below.

Before non-trivial changes, run the [three-perspective check](docs/contracts/working-discipline.md#priority-order-and-pre-code-judgment)
and apply only the sections triggered by the work:

- Priority order, stage rigor, and object triggers: [working-discipline.md](docs/contracts/working-discipline.md#priority-order-and-pre-code-judgment)
- Consequential assessments and ROI/alternatives: [task context and value](docs/contracts/working-discipline.md#task-context-and-value)
- Plain language, verbatim owner quotes, and `PLAN.md` ownership: [plain language and verbatim lineage](docs/contracts/working-discipline.md#plain-language-and-verbatim-lineage)
- Runtime `mermaid` flows, single-owner state, new-file responsibility comments, and anti-monolith limits: [architecture clarity and module boundaries](docs/contracts/working-discipline.md#architecture-clarity-and-module-boundaries)
- Scope, discriminating comparisons, and fallback rules: [causal investigation](docs/contracts/working-discipline.md#causal-investigation)
- Memory/read guards and diagnostics: [capacity and observability](docs/contracts/working-discipline.md#capacity-and-observability)
- Bidirectional runtime checks, environment-aware review, and open closed-loop independent review: [verification and completion](docs/contracts/working-discipline.md#verification-and-completion)

Ordinary local repairs need only the invariants, relevant tests, and verification gates below.
[PLAN.md](PLAN.md) tracks current authorized work; learning comparisons and applicability audits
live in [2026-10-13 learning and validation](docs/research/2026-10-13-working-discipline.md) and
[2026-11-16 discipline sync](docs/research/2026-11-16-working-discipline-sync.md).

## Invariants

These are not style preferences. Breaking one is a defect regardless of what it enables.

1. **Zero-store.** Lite never creates or reads a persistent history store. No code path may open,
   write, or infer `~/.cchistory`, `cchistory.sqlite`, or a Full bundle root.
2. **Read-only against sources.** Adapters read native history and nothing else. SQLite sources
   are opened `readOnly: true`. No source root is ever written to.
3. **One-way layering.** `lite-cli`/`lite-tui` → `live-runtime` → `source-adapters`/`canonical` →
   `domain`. A lower layer must never import a higher one.
4. **Semantics live in `canonical`.** The surfaces render; they do not decide what history means.
   If a CLI or TUI file starts computing linking, ordering, ranking, or usage, it is in the wrong
   package.
5. **Adapters stop at the parse boundary.** They emit probe payloads. They do not materialize
   snapshots.
6. **No mutation surface.** There is no sync, import, backup, restore, merge, GC, or migration
   command, and adding one is a product change, not an implementation detail.

When looking up native history while working here, follow
`skills/using-cchistory-lite/SKILL.md` instead of grepping adapter roots.

## Visual changes

- Do not implement a visual or interaction design before the user has reviewed and approved the
  proposed direction; prior unapproved drafts and existing layout code never count as implied consent.
- Present materially different structural or interaction directions as a short multiple-choice
  question, including the recommended option and its tradeoffs. Resolve any remaining visual
  ambiguity with the user before editing surface code.
- Diagnosis, read-only inspection, and low-fidelity proposals are allowed before approval; changes
  to CLI/TUI layout, hierarchy, styling, labels, or interaction behavior are not.
- For CLI, ANSI TUI, and the standalone offline HTML report (`apps/lite-cli/src/report/`, governed by [`docs/design/DESIGN.md`](docs/design/DESIGN.md)), keep design tokens, structural layout, and interactive client behavior in separate modules and verify any HTML layout change across desktop, half-screen, and mobile viewports before completing it.

## Before you commit

```bash
pnpm run build:lite
pnpm test                      # package tests + dependency-boundary verification
pnpm run verify:governance     # architecture rule manifest, doc governance, and harness tests
pnpm run verify:lite-artifact  # release closure builds, extracts, and runs
```

Releases are cut by the CI Release workflow — see [RELEASING.md](RELEASING.md); never `npm publish` from a dirty tree.

`pnpm test` is the gate. It runs every package's tests and then
`scripts/verify-lite-boundaries.mjs`, which walks the production dependency graph and rejects
forbidden dependencies at both manifest and import level.

## Adding a source adapter

1. Implement it under `packages/source-adapters/src/platforms/`.
2. Register it, with its slot id, display name, tier, and default roots.
3. Add sanitized fixtures under `mock_data/` — **never** real user history.
4. Cover it in the adapter test matrix, including the empty-root and malformed-input paths.
5. Document it in the README's source table.

An adapter is done when it reads a fixture corpus correctly *and* degrades safely on a missing,
empty, or corrupt root. Sources are other tools' private data; treat unexpected shapes as
evidence to preserve, not as an error to swallow.

## Tests

- Fixtures in `mock_data/` are the only input. A test that needs the developer's own history is
  not a test.
- Tests must not depend on wall-clock timing or filesystem case sensitivity. Both have already
  produced failures here: the incremental-append path keys on `file_modified_at`, so a test that
  appends to a file must advance its mtime explicitly rather than assume the preceding work took
  a measurable amount of time; and `.CCHistory` and `.cchistory` are the same directory on macOS
  and Windows.
- Use `mkdtemp` for scratch state and clean up in `finally`.

### Projection contract

Every change that can affect adapter payloads, canonical linking/order, snapshot materialization,
or a CLI/TUI view must preserve the canonical projection contract. The contract is checked by
`auditProjectionConsistency` and includes:

- every source, project, session, turn, and context reference resolves within the snapshot;
- retained conversation evidence resolves to its own session and, when present, its own
  turn, with no duplicate message identity. An assistant message without a canonical user
  turn has explicit `turn_id: null`; do not invent a turn for it. Pagination binds the complete
  ordered evidence and target, and never transfers child evidence onto a parent turn;
- declared session/project counts equal the rows projected into those buckets;
- snapshot sessions retain canonical last-real-message recency order, while turns retain canonical
  submission recency order;
- a project's `project_last_activity_at` is the latest `last_context_activity_at` among turns
  linked to that project, not observation `observed_at`, file mtime, or scan time;
- a turn cannot point at a project while claiming to be unlinked;
- structured turn token totals agree with their legacy context-summary total when both are present;
- every usage surface resolves option-B totals through the canonical usage projection;
- independent native model-call usage events retain unique identities and resolve to
  their own session and, when present, their own user turn. Session and aggregate
  usage include calls with `turn_id: null`; user-turn counts remain based on real
  user input, and assigned event totals agree with each turn's structured usage;
- every resolved turn remains reachable from exactly one resolved session and one
  project/unlinked bucket;
- a session that is the child endpoint of a `delegated_session` relation whose parent resolves
  to a different session in the same snapshot is addressable and appears under that parent as
  related work, but is omitted from top-level session collections and project-browser trees.
  Its turns stay on the child session and remain visible in the parent project bucket.
  Message-level ancestry (for example Claude `parentUuid`) and orphan children stay visible.

The live-runtime fixture matrix must assert zero projection issues for every registered source.
Surface tests must also include adversarial shapes that ordinary history rarely produces but that
break identity if handled positionally: duplicate titles, interleaved sessions, empty/turn-less
sessions, cross-project selections, and search results. A new adapter is incomplete until its
sanitized fixture participates in that matrix; do not rely on a developer's personal history to
prove the projection.

Projection issues are non-fatal evidence, not permission to silently repair or drop source data.
Keep them on the in-memory snapshot, expose them in every read-only surface, and add a regression
test for each issue shape. If the contract changes, update the audit, fixture matrix, and this
section in the same change.

## Architecture rules

`architecture-rules.json` declares the forbidden-import rules; `verify-architecture-boundaries.mjs`
enforces them. A rule that matches zero production files fails as a *vacuous rule* — so if you
remove a package, remove or retarget its rule rather than leaving a dead one behind.
