/**
 * Role: Layer 1 visual design tokens (Direction B — 1A Sand warm daylight paper,
 * Radix/Apple accessible palette, modern serif + system sans typography, print reset,
 * and reduced-motion rules) for the standalone offline HTML report.
 * Out of scope: Structural layout grids (report-layout.ts) and HTML/JS rendering.
 */

export const REPORT_TOKENS_CSS = `
:root {
  --surface-page: #f6f3ec;
  --surface-figure: #ffffff;
  --surface-subtle: #efeae0;
  --surface-hover: #f7f4ee;
  --surface-glass: rgba(246, 243, 236, 0.92);

  --ink-primary: #1c1917;
  --ink-body: #44403c;
  --ink-muted: #57534e;
  --ink-faint: #78716c;

  --border-subtle: rgba(28, 25, 23, 0.10);
  --border-strong: rgba(28, 25, 23, 0.22);

  --accent-primary: #0066cc;
  --accent-primary-soft: rgba(0, 102, 204, 0.10);
  --accent-secondary: #1d7a52;
  --accent-secondary-soft: rgba(29, 122, 82, 0.10);
  --accent-neutral: #78716c;
  --accent-neutral-soft: rgba(120, 113, 108, 0.12);

  --cal-empty: #ebe6dc;
  --cal-slot-0: #0066cc;
  --cal-slot-1: #1d7a52;
  --cal-slot-2: #78716c;

  --mix-input: #0066cc;
  --mix-cache-read: #1d7a52;
  --mix-cache-write: #b45309;
  --mix-output: #57534e;
  --mix-reasoning: #7c3aed;

  --sev-high-fg: #b91c1c;
  --sev-high-bg: #fef2f2;
  --sev-high-border: rgba(185, 28, 28, 0.22);
  --sev-med-fg: #92400e;
  --sev-med-bg: #fffbeb;
  --sev-med-border: rgba(146, 64, 14, 0.22);
  --sev-ok-fg: #166534;
  --sev-ok-bg: #f0fdf4;
  --sev-ok-border: rgba(22, 101, 52, 0.20);

  --font-serif: "New York", "Iowan Old Style", "Songti SC", "Noto Serif SC", Georgia, "Times New Roman", serif;
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", Roboto, system-ui, sans-serif;
  --font-mono: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;

  --radius-card: 14px;
  --radius-sm: 8px;
  --radius-pill: 9999px;

  --space-section: 56px;
  --ease-ui: 185ms cubic-bezier(0.22, 1, 0.36, 1);
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}

@media print {
  :root {
    --surface-page: #ffffff;
    --surface-subtle: #f5f5f4;
  }
  body {
    background: #ffffff !important;
    font-size: 11pt;
  }
  .top-strip, .focus-bar, .table-toggle-btn, .report-tooltip {
    display: none !important;
  }
  .page-wrap {
    max-width: none !important;
    padding: 0 !important;
  }
  .story-row {
    grid-template-columns: 1fr !important;
    row-gap: 10px !important;
  }
  .sidenote {
    grid-column: 1 !important;
    border-left: 2px solid #a8a29e !important;
    padding: 6px 12px !important;
    background: #f5f5f4 !important;
  }
  .figure-card, .chapter {
    break-inside: avoid;
  }
}
`;
