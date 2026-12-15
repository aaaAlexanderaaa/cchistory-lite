/**
 * Role: Pure HTML5 document shell builder for the standalone offline annual & audit
 * report (Direction B — 1A Sand warm narrative briefing), masthead/KPI blocks, and
 * XSS-safe JSON embedding with bilingual (`zh` default, `en`) localization.
 * Out of scope: CSS definitions (report-tokens/layout/components-css.ts), chapter
 * templates (report-sections.ts), client JS (report-client.ts), and CLI I/O.
 */
import type { UsageAuditReportPayload } from "@cchistory/domain";
import { REPORT_CLIENT_JS } from "./report-client.js";
import { REPORT_COMPONENTS_CSS } from "./report-components-css.js";
import { getReportStrings, type ReportUiStrings } from "./report-i18n.js";
import { REPORT_LAYOUT_CSS } from "./report-layout.js";
import { buildDataChapters, buildInventoryChapter } from "./report-sections.js";
import { REPORT_TOKENS_CSS } from "./report-tokens.js";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

export function fmtUsd(value: number): string {
  if (!Number.isFinite(value)) return "$0.00";
  if (value >= 1000) return `$${Math.round(value).toLocaleString("en-US")}`;
  if (value >= 0.01) return `$${value.toFixed(2)}`;
  return value > 0 ? `$${value.toFixed(4)}` : "$0.00";
}

export function fmtCompact(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function serializeSafeReportJson(report: UsageAuditReportPayload): string {
  const strings = getReportStrings(report.lang);
  const slimCalendars: Record<string, unknown> = {};
  for (const [colorBy, cal] of Object.entries(report.calendars)) {
    if (!cal) continue;
    slimCalendars[colorBy] = {
      week_count: cal.week_count,
      categories: cal.categories.map((cat) => ({
        key: cat.key,
        label: cat.label,
        color_slot: cat.color_slot,
        share: cat.share,
        is_other: cat.is_other,
      })),
      days: cal.days
        .filter((d) => d.in_range)
        .map((d) =>
          d.call_count === 0
            ? { date: d.date, week_index: d.week_index, weekday: d.weekday, in_range: true, call_count: 0 }
            : {
                date: d.date,
                week_index: d.week_index,
                weekday: d.weekday,
                in_range: true,
                call_count: d.call_count,
                adjusted_cost_usd: d.adjusted_cost_usd,
                total_tokens: d.total_tokens,
                cache_hit_ratio: d.cache_hit_ratio,
                intensity_level: d.intensity_level,
                top_categories: d.top_categories.slice(0, 3).map((s) => ({
                  key: s.key,
                  label: s.label,
                  color_slot: s.color_slot,
                  share: s.share,
                })),
              },
        ),
    };
  }
  const embedded = {
    schema: report.schema,
    lang: report.lang,
    timezone: report.timezone,
    i18n: strings.client,
    calendars: slimCalendars,
    monthly_trend: report.monthly_trend,
    hourly_profile: report.hourly_profile,
    breakdowns: report.breakdowns,
  };
  return JSON.stringify(embedded)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

export function renderUsageAuditReportHtml(report: UsageAuditReportPayload): string {
  const t = getReportStrings(report.lang);
  const { overview, period, scope, narrative, read_status, inventory } = report;
  const isEmpty = overview.total_calls === 0 && !overview.aggregate_entry_count;
  const titleText = period.start_date && period.end_date
    ? `${t.titlePrefix} (${period.start_date}${t.titleRangeSep}${period.end_date})`
    : t.titlePrefix;

  const privacyBadge = report.anonymized
    ? `<span class="privacy-badge is-anon">${escapeHtml(t.privacyAnon)}</span>`
    : `<span class="privacy-badge">${escapeHtml(t.privacyDefault)}</span>`;

  const navLinks = [
    `<a class="nav-pill" href="#overview">${escapeHtml(t.navOverview)}</a>`,
    ...(!isEmpty
      ? [
          `<a class="nav-pill" href="#rhythm">${escapeHtml(t.navRhythm)}</a>`,
          `<a class="nav-pill" href="#spend">${escapeHtml(t.navSpend)}</a>`,
          `<a class="nav-pill" href="#audit">${escapeHtml(t.navAudit)}</a>`,
        ]
      : []),
    ...(inventory ? [`<a class="nav-pill" href="#inventory">${escapeHtml(t.navInventory)}</a>`] : []),
  ].join("");

  const mastheadSide = buildMastheadSidenote(report, t);
  const readStatusBanner = buildReadStatusBanner(read_status, t);
  const kpiCards = buildKpiGrid(report, t);
  const bodyChapters = isEmpty ? buildEmptyPanel(report, t) : buildDataChapters(report, t);
  const inventoryChapter = inventory ? buildInventoryChapter(report, inventory, isEmpty ? 1 : 4, t) : "";
  const generatedTs = report.generated_at.slice(0, 19).replace("T", " ");

  return `<!doctype html>
<html lang="${t.htmlLang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(titleText)}</title>
  <style>${REPORT_TOKENS_CSS}${REPORT_LAYOUT_CSS}${REPORT_COMPONENTS_CSS}</style>
</head>
<body>
  <header class="top-strip">
    <div class="top-strip-inner">
      <a class="brand-mark" href="#overview"><span class="brand-dot" aria-hidden="true"></span>CC History Lite</a>
      <nav class="nav-pills" aria-label="Report chapters">${navLinks}</nav>
      ${privacyBadge}
    </div>
  </header>

  <main class="page-wrap" id="overview">
    <section class="masthead">
      <div class="story-row">
        <div class="story-main">
          <p class="kicker">${escapeHtml(t.kicker)}</p>
          <h1 class="report-title">${escapeHtml(narrative.headline)}</h1>
          <p class="lead-prose">${escapeHtml(narrative.lead)}</p>
          <div class="meta-line">
            <span>${escapeHtml(t.metaWindow)}<strong class="num">${escapeHtml(period.start_date || "—")} → ${escapeHtml(period.end_date || "—")}</strong></span>
            <span>${escapeHtml(t.metaTimezone)}<strong>${escapeHtml(report.timezone)}</strong></span>
            <span>${escapeHtml(t.metaHosts)}<strong class="num">${scope.host_count}</strong></span>
            <span>${escapeHtml(t.metaSources)}<strong class="num">${scope.source_count}</strong></span>
            ${scope.directory_label ? `<span>${escapeHtml(t.metaScope)}<strong>${escapeHtml(scope.directory_label)}</strong></span>` : ""}
          </div>
        </div>
        <aside class="sidenote" aria-label="${escapeHtml(t.sideMethodTitle)}">${mastheadSide}</aside>
      </div>
      ${readStatusBanner}
      ${kpiCards}
    </section>

    ${bodyChapters}
    ${inventoryChapter}

    <footer class="colophon">
      <span>${t.colophonLeft(escapeHtml(report.schema), escapeHtml(generatedTs))}</span>
      <span>${escapeHtml(t.colophonRight)}</span>
    </footer>
  </main>

  <div id="report-tooltip" class="report-tooltip" role="tooltip" aria-hidden="true"></div>
  <script id="report-data" type="application/json">${serializeSafeReportJson(report)}</script>
  <script>${REPORT_CLIENT_JS}</script>
</body>
</html>
`;
}

function buildMastheadSidenote(report: UsageAuditReportPayload, t: ReportUiStrings): string {
  const { scope, period } = report;
  const notes: string[] = [];
  notes.push(`<span class="sidenote-title">${escapeHtml(t.sideMethodTitle)}</span>`);
  notes.push(`<p>${escapeHtml(report.anonymized ? t.sideMethodAnon : t.sideMethodDefault)}</p>`);
  if (period.clamped_to_max_year) {
    const calWindow =
      period.calendar_start_date && period.calendar_end_date
        ? ` (${period.calendar_start_date} → ${period.calendar_end_date})`
        : "";
    notes.push(`<p>${escapeHtml(`${t.sideClamped}${calWindow}`)}</p>`);
  }
  if (scope.applied_rule_names.length > 0) {
    notes.push(`<p>${escapeHtml(t.sideRulesPrefix)}${escapeHtml(scope.applied_rule_names.slice(0, 3).join(", "))}</p>`);
  }
  if (scope.unpriced_models.length > 0) {
    notes.push(`<p>${escapeHtml(t.sideUnpricedPrefix)} (${scope.unpriced_models.length}): ${escapeHtml(scope.unpriced_models.slice(0, 3).join(", "))}</p>`);
  }
  return notes.join("");
}

function buildReadStatusBanner(readStatus: UsageAuditReportPayload["read_status"], t: ReportUiStrings): string {
  if (readStatus.status === "no_known_gaps") return "";
  const details: string[] = [];
  if (readStatus.source_error_count > 0) details.push(t.readStatusErr(readStatus.source_error_count));
  if (readStatus.loss_warning_count > 0) details.push(t.readStatusLoss(readStatus.loss_warning_count));
  if (readStatus.projection_issue_count > 0) details.push(t.readStatusProj(readStatus.projection_issue_count));
  if (readStatus.unknown_directory_sessions > 0) details.push(t.readStatusUnknownDir(readStatus.unknown_directory_sessions));
  const reasonLine = readStatus.reasons.length > 0 ? `${t.readStatusReasonsPrefix}${readStatus.reasons.join(", ")}` : "";
  return `<div class="notice-banner" role="status"><strong>${escapeHtml(t.readStatusHeading(readStatus.status))}</strong>${escapeHtml(details.join(" · ") || t.readStatusFallback)}${escapeHtml(reasonLine)}</div>`;
}

function buildKpiGrid(report: UsageAuditReportPayload, t: ReportUiStrings): string {
  const { overview } = report;
  const hitLabel = overview.cache_hit_ratio !== null ? `${(overview.cache_hit_ratio * 100).toFixed(1)}%` : t.kpiCacheNA;
  const quotaSub = overview.quota_limit_usd !== undefined && overview.quota_percent !== undefined
    ? t.kpiQuotaPart(overview.quota_percent, overview.quota_limit_usd)
    : "";
  const activeSub = overview.highlights.total_days > 0
    ? t.kpiActiveSub(Math.round(overview.highlights.active_ratio * 100), overview.highlights.total_days, overview.highlights.longest_streak_days)
    : t.kpiActiveZero(overview.highlights.longest_streak_days);

  return `<div class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">${escapeHtml(t.kpiSpendLabel)}</div>
      <div class="kpi-val">${escapeHtml(fmtUsd(overview.adjusted_cost_usd))}</div>
      <div class="kpi-sub num">${escapeHtml(t.kpiListPrefix)}${escapeHtml(fmtUsd(overview.list_cost_usd))}${escapeHtml(quotaSub)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">${escapeHtml(t.kpiRhythmLabel)}</div>
      <div class="kpi-val">${escapeHtml(t.kpiDaysValue(overview.highlights.active_days))}</div>
      <div class="kpi-sub num">${escapeHtml(activeSub)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">${escapeHtml(t.kpiCacheLabel)}</div>
      <div class="kpi-val">${escapeHtml(hitLabel)}</div>
      <div class="kpi-sub num">${escapeHtml(t.kpiCacheSaved(fmtUsd(overview.cache_savings_usd)))}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">${escapeHtml(t.kpiCallsLabel)}</div>
      <div class="kpi-val">${escapeHtml(fmtCompact(overview.total_tokens))}</div>
      <div class="kpi-sub num">${escapeHtml(t.kpiCallsSub(overview.total_calls, overview.total_sessions))}</div>
    </div>
  </div>`;
}

function buildEmptyPanel(report: UsageAuditReportPayload, t: ReportUiStrings): string {
  return `<section class="empty-panel">
    <h2>${escapeHtml(t.emptyHeading)}</h2>
    <p>${escapeHtml(report.narrative.rhythm_note)}</p>
    <p>${escapeHtml(t.emptyHintPrefix)}<code>cchistory-lite report --all-time</code>${escapeHtml(t.emptyHintMiddle)}<code>cchistory-lite report --digest &lt;dir&gt;</code>${escapeHtml(t.emptyHintSuffix)}</p>
  </section>`;
}
