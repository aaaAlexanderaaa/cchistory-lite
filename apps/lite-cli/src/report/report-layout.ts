/**
 * Role: Layer 2 structural CSS shell for Direction B (Warm Annual Narrative Briefing):
 * responsive 2-column reading + right-margin sidenote grid, inline narrow-screen
 * sidenote reflow, KPI strip, figure cards, pill controls, tables, anomalies,
 * inventory blocks, and zero-shift floating tooltip.
 * Out of scope: Design tokens (report-tokens.ts) and DOM/JS interactivity.
 */

export const REPORT_LAYOUT_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--surface-page);
  color: var(--ink-body);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
}
.num, td.num, th.num, .kpi-val { font-variant-numeric: tabular-nums; }
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}

/* Sticky top jump strip */
.top-strip {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--surface-glass);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border-subtle);
}
.top-strip-inner {
  max-width: 1116px;
  margin: 0 auto;
  padding: 10px 28px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.brand-mark {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
  letter-spacing: -0.01em;
  text-decoration: none;
}
.brand-dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: var(--accent-primary);
  display: inline-block;
}
.nav-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.nav-pill {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-muted);
  text-decoration: none;
  padding: 5px 11px;
  border-radius: var(--radius-pill);
  transition: background-color var(--ease-ui), color var(--ease-ui);
}
.nav-pill:hover { background: var(--surface-subtle); color: var(--ink-primary); }
.privacy-badge {
  font-size: 12px;
  font-weight: 500;
  color: var(--accent-secondary);
  background: var(--accent-secondary-soft);
  padding: 4px 10px;
  border-radius: var(--radius-pill);
  white-space: nowrap;
}
.privacy-badge.is-anon {
  color: var(--accent-primary);
  background: var(--accent-primary-soft);
}

/* Page & 2-column reading + right-margin sidenote shell */
.page-wrap {
  max-width: 1116px;
  margin: 0 auto;
  padding: 40px 28px 80px;
}
.story-row {
  display: grid;
  grid-template-columns: minmax(0, 760px) 260px;
  column-gap: 40px;
  align-items: start;
}
.story-main { grid-column: 1; min-width: 0; }
.sidenote {
  grid-column: 2;
  font-size: 13px;
  line-height: 1.55;
  color: var(--ink-muted);
  padding: 2px 0 2px 14px;
  border-left: 2px solid var(--border-subtle);
}
.sidenote-title {
  display: block;
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ink-primary);
  margin-bottom: 4px;
}
.sidenote p { margin: 0 0 8px; }
.sidenote p:last-child { margin-bottom: 0; }

/* Masthead & editorial headings */
.masthead { margin-bottom: 32px; }
.kicker {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--accent-primary);
  margin: 0 0 10px;
}
h1.report-title {
  font-family: var(--font-serif);
  font-size: clamp(28px, 3.6vw, 40px);
  line-height: 1.18;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink-primary);
  margin: 0 0 14px;
  text-wrap: balance;
}
.lead-prose {
  font-size: 16px;
  line-height: 1.65;
  color: var(--ink-body);
  margin: 0 0 14px;
  text-wrap: pretty;
}
.meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  font-size: 12.5px;
  color: var(--ink-muted);
}

/* Status & empty-state banners */
.notice-banner {
  border-radius: var(--radius-card);
  padding: 14px 18px;
  margin: 0 0 28px;
  border: 1px solid var(--sev-med-border);
  background: var(--sev-med-bg);
  color: var(--sev-med-fg);
  font-size: 13.5px;
  line-height: 1.55;
}
.notice-banner strong { display: block; margin-bottom: 4px; font-weight: 600; }
.empty-panel {
  background: var(--surface-figure);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  padding: 28px 24px;
  margin-bottom: 32px;
}
.empty-panel h2 {
  font-family: var(--font-serif);
  font-size: 22px;
  margin: 0 0 8px;
  color: var(--ink-primary);
}
.empty-panel code {
  font-family: var(--font-mono);
  font-size: 12.5px;
  background: var(--surface-subtle);
  padding: 2px 6px;
  border-radius: 5px;
  color: var(--ink-primary);
}

/* 4-card KPI overview strip */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin: 24px 0 0;
}
.kpi-card {
  background: var(--surface-figure);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  padding: 16px 18px;
  min-width: 0;
}
.kpi-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-muted);
  margin-bottom: 6px;
}
.kpi-val {
  font-family: var(--font-serif);
  font-size: 26px;
  line-height: 1.15;
  font-weight: 600;
  color: var(--ink-primary);
  letter-spacing: -0.015em;
  margin-bottom: 6px;
  overflow-wrap: anywhere;
}
.kpi-sub {
  font-size: 12px;
  line-height: 1.45;
  color: var(--ink-muted);
}

/* Chapters */
.chapter {
  margin-top: var(--space-section);
  padding-top: 28px;
  border-top: 1px solid var(--border-subtle);
  scroll-margin-top: 68px;
}
.chapter-num {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-muted);
  margin-bottom: 6px;
}
h2.chapter-title {
  font-family: var(--font-serif);
  font-size: clamp(22px, 2.5vw, 27px);
  line-height: 1.25;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--ink-primary);
  margin: 0 0 10px;
  text-wrap: balance;
}
.chapter-takeaway {
  font-size: 15px;
  color: var(--ink-body);
  margin: 0 0 22px;
  text-wrap: pretty;
}

/* Figure cards & controls */
.figure-card {
  background: var(--surface-figure);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  padding: 20px 22px;
  margin-bottom: 18px;
  min-width: 0;
}
.figure-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.figure-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-primary);
  margin: 0;
}
.figure-caption {
  font-size: 12.5px;
  color: var(--ink-muted);
  margin: 10px 0 0;
}
.pill-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  background: var(--surface-subtle);
  border-radius: var(--radius-pill);
  flex-wrap: wrap;
}
.pill-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--ink-muted);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: var(--radius-pill);
  cursor: pointer;
  transition: background-color var(--ease-ui), color var(--ease-ui);
}
.pill-btn:hover { color: var(--ink-primary); }
.pill-btn[aria-selected="true"] {
  background: var(--surface-figure);
  color: var(--ink-primary);
  box-shadow: 0 1px 2px rgba(28, 25, 23, 0.08);
}
:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 2px;
}

/* Focus+Context banner */
.focus-bar {
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 14px;
  margin: 0 0 14px;
  border-radius: var(--radius-sm);
  background: var(--accent-primary-soft);
  color: var(--ink-primary);
  font-size: 13px;
}
.focus-bar.is-active { display: flex; }
.focus-clear-btn {
  appearance: none;
  border: 1px solid var(--border-strong);
  background: var(--surface-figure);
  color: var(--ink-primary);
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--radius-pill);
  cursor: pointer;
}
`;
