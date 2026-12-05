/**
 * Role: Layer 2 component CSS for the standalone HTML report: calendar wall,
 * SVG chart hits, 5-part cost mix bar, cache distribution, breakdown tables,
 * anomalies, inventory badges, zero-shift tooltip, colophon, and narrow breakpoints.
 * Out of scope: Page/grid shell (report-layout.ts) and design tokens (report-tokens.ts).
 */

export const REPORT_COMPONENTS_CSS = `
/* Calendar SVG wall & legend */
.cal-scroll {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  padding-bottom: 4px;
}
.cal-svg { display: block; min-width: 688px; width: 100%; height: auto; }
.cal-day { cursor: pointer; transition: opacity var(--ease-ui); }
.cal-day.is-dimmed { opacity: 0.22; }
.cal-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  margin-top: 12px;
  font-size: 12.5px;
  color: var(--ink-muted);
}
.legend-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid transparent;
  background: transparent;
  padding: 3px 8px;
  border-radius: var(--radius-pill);
  font-family: var(--font-sans);
  font-size: 12.5px;
  color: var(--ink-body);
  cursor: pointer;
  transition: background-color var(--ease-ui), border-color var(--ease-ui);
}
.legend-chip:hover { background: var(--surface-subtle); }
.legend-chip.is-active {
  background: var(--accent-primary-soft);
  border-color: var(--accent-primary);
  color: var(--ink-primary);
  font-weight: 600;
}
.swatch {
  width: 10px; height: 10px; border-radius: 3px; display: inline-block; flex-shrink: 0;
}

/* Charts grid */
.chart-svg { display: block; width: 100%; height: auto; }
.bar-hit { cursor: pointer; transition: opacity var(--ease-ui); }
.bar-hit:hover { opacity: 0.85; }

/* 5-part cost mix & cache distribution */
.mix-bar {
  display: flex;
  width: 100%;
  height: 16px;
  border-radius: var(--radius-pill);
  overflow: hidden;
  background: var(--cal-empty);
  margin: 10px 0 14px;
}
.mix-seg { height: 100%; min-width: 2px; }
.mix-legend {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
  gap: 8px 14px;
  font-size: 12.5px;
}
.mix-item { display: flex; align-items: center; gap: 7px; color: var(--ink-body); }
.cache-buckets {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--border-subtle);
}
.cache-bucket {
  background: var(--surface-page);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
}
.cache-bucket-label { font-size: 12px; color: var(--ink-muted); }
.cache-bucket-val { font-size: 15px; font-weight: 600; color: var(--ink-primary); margin-top: 2px; }

/* Breakdown tables */
.table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
}
.data-table th {
  text-align: left;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-muted);
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap;
}
.data-table th.num, .data-table td.num { text-align: right; white-space: nowrap; }
.data-table td {
  padding: 10px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--ink-body);
  vertical-align: middle;
}
.data-table tbody tr.is-interactive {
  cursor: pointer;
  transition: background-color var(--ease-ui), opacity var(--ease-ui);
}
.data-table tbody tr.is-interactive:hover { background: var(--surface-hover); }
.data-table tbody tr.is-focused { background: var(--accent-primary-soft); }
.data-table tbody tr.is-focused td:first-child { color: var(--accent-primary); font-weight: 600; }
.data-table tbody tr.is-dimmed { opacity: 0.42; }
.row-label { font-weight: 500; color: var(--ink-primary); word-break: break-word; }
.share-bar-wrap {
  display: inline-flex; align-items: center; gap: 8px; min-width: 96px; justify-content: flex-end;
}
.share-track {
  display: inline-block;
  width: 52px; height: 6px; border-radius: 99px; background: var(--cal-empty); overflow: hidden;
  vertical-align: middle;
}
.share-fill { display: block; height: 100%; background: var(--accent-primary); border-radius: 99px; }
.table-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 12px;
  font-size: 12.5px;
  color: var(--ink-muted);
}
.table-toggle-btn {
  appearance: none;
  border: 1px solid var(--border-strong);
  background: var(--surface-figure);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 500;
  padding: 6px 14px;
  border-radius: var(--radius-pill);
  cursor: pointer;
  transition: background-color var(--ease-ui);
}
.table-toggle-btn:hover { background: var(--surface-subtle); }

/* Anomalies & Inventory */
.anomaly-list { display: flex; flex-direction: column; gap: 10px; }
.anomaly-card {
  background: var(--surface-figure);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  padding: 14px 16px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}
.sev-pill {
  display: inline-block;
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  margin-right: 8px;
  vertical-align: middle;
}
.sev-high { color: var(--sev-high-fg); background: var(--sev-high-bg); border: 1px solid var(--sev-high-border); }
.sev-medium { color: var(--sev-med-fg); background: var(--sev-med-bg); border: 1px solid var(--sev-med-border); }
.sev-low { color: var(--ink-muted); background: var(--surface-subtle); border: 1px solid var(--border-subtle); }
.sev-ok { color: var(--sev-ok-fg); background: var(--sev-ok-bg); border: 1px solid var(--sev-ok-border); }
.anomaly-head { font-size: 14px; font-weight: 600; color: var(--ink-primary); margin-bottom: 4px; }
.anomaly-detail { font-size: 13px; color: var(--ink-muted); }
.anomaly-impact { font-size: 14px; font-weight: 600; color: var(--ink-primary); white-space: nowrap; }
.calm-ok-card {
  background: var(--sev-ok-bg);
  border: 1px solid var(--sev-ok-border);
  color: var(--sev-ok-fg);
  border-radius: var(--radius-card);
  padding: 16px 18px;
  font-size: 14px;
}
.agent-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.agent-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 12px;
  border-radius: var(--radius-pill);
  background: var(--surface-page);
  border: 1px solid var(--border-subtle);
  font-size: 13px;
  color: var(--ink-primary);
}
.agent-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent-neutral); }
.agent-dot.is-active { background: var(--accent-secondary); }
.ext-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
  font-size: 13px;
  color: var(--ink-muted);
  margin-top: 10px;
}

/* Floating zero-shift tooltip */
.report-tooltip {
  position: fixed;
  top: 0; left: 0;
  z-index: 60;
  pointer-events: none;
  opacity: 0;
  visibility: hidden;
  max-width: 280px;
  background: #1c1917;
  color: #fafaf9;
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 12.5px;
  line-height: 1.45;
  box-shadow: 0 8px 24px rgba(28, 25, 23, 0.26);
}
.report-tooltip.is-visible { opacity: 1; visibility: visible; }
.tt-title { font-weight: 600; color: #ffffff; margin-bottom: 4px; }
.tt-row { display: flex; justify-content: space-between; gap: 14px; color: #d6d3d1; }
.tt-row strong { color: #ffffff; font-variant-numeric: tabular-nums; }

/* Colophon footer */
.colophon {
  margin-top: 64px;
  padding-top: 22px;
  border-top: 1px solid var(--border-subtle);
  font-size: 12.5px;
  color: var(--ink-muted);
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

/* Responsive tier 2: half-screen (<1120px) — collapse sidenotes inline right under their paragraph */
@media (max-width: 1119px) {
  .story-row {
    grid-template-columns: minmax(0, 1fr);
    row-gap: 12px;
  }
  .sidenote {
    grid-column: 1;
    background: var(--surface-subtle);
    border-left: 3px solid var(--accent-primary);
    border-radius: 0 10px 10px 0;
    padding: 10px 14px;
    margin-bottom: 10px;
  }
  .page-wrap { max-width: 820px; padding: 32px 22px 64px; }
}

/* Responsive tier 3: mobile (<760px) */
@media (max-width: 759px) {
  .top-strip { position: static; }
  .top-strip-inner { padding: 10px 16px; gap: 8px; }
  .nav-pills {
    order: 3;
    flex-basis: 100%;
    flex-wrap: nowrap;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    gap: 4px;
    padding-bottom: 2px;
  }
  .nav-pill { white-space: nowrap; flex-shrink: 0; padding: 6px 10px; }
  .page-wrap { padding: 20px 16px 56px; }
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .kpi-val { font-size: 22px; }
  .cache-buckets { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .figure-card { padding: 16px; }
  .pill-btn, .nav-pill, .table-toggle-btn, .focus-clear-btn {
    min-height: 40px;
    display: inline-flex;
    align-items: center;
  }
  .anomaly-card { flex-direction: column; gap: 6px; }
}
`;
