---
doc_type: design
status: current
authority: reference
last_reconciled: 2026-12-05
---

# CC History Lite — Static HTML Report Design (`DESIGN.md`)

Owner-approved direction (2026-12-05, M4): **Direction B — Warm Annual Narrative Briefing** (`1A Sand` warm daylight paper, modern serif display headings, wide-screen right-margin sidenotes collapsing inline on half-screen and mobile viewports), invoked via `cchistory-lite report [output.html]` with `--lang zh|en` (default `zh`), `--with-inventory`, and `--anonymize`.

## 1. Domain posture, opening question, and reading cadence

- **Posture**: Standalone offline document (`file://` double-click or browser archive), zero network requests, zero persistent store.
- **Opening 30-second question**: *"Across my coding agents over the last year, how much did I spend, how well did prompt caching hold up, where were the peaks and anomalies, and what local agent/MCP config is sitting idle?"*
- **Core entities**: Time window (≤ 366-day calendar wall + monthly/hourly rhythm), Models, Sources, Projects, Hosts/Roles, Ranked Anomalies, and optional Local Agent/MCP/Startup Inventory.
- **Dominant cadence**: Calm linear annual review (top-down narrative chapters with plain takeaways and right-margin sidenotes) paired with click-to-focus cross-highlighting across the 53-week calendar wall and multi-dimension tables.

## 2. Visual tokens (`apps/lite-cli/src/report/report-tokens.ts`)

All colors derive from Radix Colors v3 (`sand`, `slate`, `blue`, `jade`/`sage`, `amber`, `red`) and Apple system blue (`#0071e3` / `#0066cc`) with verified WCAG AA contrast (`>= 4.5:1` for text, `>= 3:1` for borders and active marks):

| Token | Value | Role & contrast |
| --- | --- | --- |
| `--surface-page` | `#f6f3ec` | Unified warm sand reading sheet (`1A Sand`) |
| `--surface-figure` | `#ffffff` | Clean figure/table containers (`1px solid var(--border-subtle)`) |
| `--surface-subtle` | `#efeae0` | Inline mobile sidenotes, pill rail, subtle table header tint |
| `--ink-primary` | `#1c1917` | Primary headings & tabular numbers (`15.2:1` on `#f6f3ec`) |
| `--ink-body` | `#44403c` | Narrative prose (`9.1:1` on `#f6f3ec`) |
| `--ink-muted` | `#57534e` | Secondary metadata, axis labels, sidenotes (`6.6:1` on `#f6f3ec`) |
| `--border-subtle` | `rgba(28, 25, 23, 0.10)` | `1px` crisp structural dividers and figure edges |
| `--accent-primary` | `#0066cc` | Top-1 category, primary focal bars, focus rings (`5.4:1` on `#ffffff`) |
| `--accent-secondary` | `#1d7a52` | Top-2 category (Sage Green), healthy cache rate (`5.1:1` on `#ffffff`) |
| `--accent-neutral` | `#78716c` | "Other" category (slot 2) & baseline comparison bars |
| `--sev-high-fg` / `--sev-high-bg` | `#b91c1c` / `#fef2f2` | High-impact anomalies (`6.1:1`) |
| `--sev-med-fg` / `--sev-med-bg` | `#92400e` / `#fffbeb` | Medium-impact anomalies & unused MCP tags (`6.8:1`) |

- **Typography**: Modern serif headings (`"New York", "Iowan Old Style", "Songti SC", "Noto Serif SC", Georgia, serif`) + clean system sans body (`-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", system-ui, sans-serif`). Latin headings apply `text-wrap: balance`; prose applies `text-wrap: pretty`; every numeric figure and table column enables `font-variant-numeric: tabular-nums`. Minimum text size `12px` (`11px` only on calendar weekday axis ticks if needed, prefer `12px`).
- **Geometry & motion**: `14px` figure corners, `9999px` pill controls, `185ms cubic-bezier(0.22, 1, 0.36, 1)` hover/focus transitions restricted to `opacity`/`background-color`/`transform`, fully suppressed under `prefers-reduced-motion: reduce`.

## 3. Three-layer CSS & responsive layout (`apps/lite-cli/src/report/report-layout.ts`)

1. **Tokens layer** (`report-tokens.ts`): Custom properties, print resets (`@media print`).
2. **Layout shell** (`report-layout.ts`):
   - **Wide desktop (`>= 1120px`)**: Two-column reading grid (`minmax(0, 760px) 260px`, `40px` gap) with calm narrative chapters + figures on the left and chapter-aligned right-margin sidenotes on the right, plus a lightweight sticky top control strip (chapter jump pills + privacy badge).
   - **Half-screen (`760–1119px`) & Mobile (`360–759px`)**: Collapses to a single fluid reading column; right-margin sidenotes automatically appear as **inline notes directly beneath the exact paragraph** (never dumped at section or document end). Interactive controls keep `>= 40px` touch target height on narrow viewports; the 53-week SVG calendar scrolls locally inside an `overflow-x: auto` frame without page-level horizontal overflow.
3. **Interactive behavior (`report-client.ts`)**:
   - Floating `pointer-events: none` tooltips (`0px` layout shift on hover/focus).
   - Keyboard-accessible pill tabs (`role="tablist"`), clickable calendar cells & table rows (`Tab`, `Enter`/`Space`, `Escape` clears Focus+Context filter).
   - URL hash synchronization (`#by=source&dim=model&focus=<key>&all=1`) so reloads, shared links, and browser Back/Forward preserve exact state.

## 4. Signal provenance, privacy, and state matrix

- **Privacy boundary**: Strictly prompt-free, title-free, path-free, and secret-free at the canonical seam (`packages/canonical/src/report.ts`). Default mode keeps project display basenames and host labels; `--anonymize` deterministically replaces them with `Project A`, `Project B`, ..., `Host 1`, `Host 2`, ... across every chart, table, and anomaly.
- **State matrix**:
  - **Normal**: Full 4-chapter (or 3-chapter without `--with-inventory`) narrative briefing with live SVG calendar, monthly/24h rhythm, 5-part cost mix, multi-dimension tables (Top 5 + expand all with live `shown / total` denominator), and ranked anomalies.
  - **Empty (`total_calls === 0`)**: Calm empty-window banner explaining why no calls matched the selected range/filters with the exact next CLI command to widen `--since` or include `--digest`.
  - **Partial / Unverified `read_status`**: Explicit amber notice banner summarizing source errors, loss warnings, or time-window pruning diagnostics without hiding readable usage.
  - **No anomalies**: Explicit positive verification block ("No high-impact cache misses, tool loops, or context bloat detected in this window").
  - **No JS fallback**: Core KPI summary, narrative takeaways, and primary breakdown table render statically in HTML before client JS hydrates interactive SVG charts.
