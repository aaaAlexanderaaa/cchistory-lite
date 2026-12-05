/**
 * Role: Pure HTML chapter renderers for the standalone offline annual & audit report
 * (Rhythm, Spend/Cost Mix/Breakdown SSR, Diagnostic Audit, and optional Local Inventory)
 * localized via `ReportUiStrings`.
 * Out of scope: Document shell, masthead, KPI strip, and JSON embedding (report-html.ts).
 */
import type {
  ReportBreakdownDimension,
  ReportBreakdownRow,
  ReportInventorySection,
  UsageAuditReportPayload,
  UsageCalendarColorBy,
} from "@cchistory/domain";
import type { ReportUiStrings } from "./report-i18n.js";
import { escapeHtml, fmtCompact, fmtUsd } from "./report-html.js";

const CALENDAR_DIMS: readonly UsageCalendarColorBy[] = ["source", "model", "project", "host", "role"];
const TABLE_DIMS: readonly ReportBreakdownDimension[] = ["model", "source", "project", "host", "role"];

export function buildDataChapters(report: UsageAuditReportPayload, t: ReportUiStrings): string {
  const { overview, narrative, breakdowns, anomalies } = report;
  const availableCalDims = CALENDAR_DIMS.filter((key) => Boolean(report.calendars[key]?.days.length));
  const availableTableDims = TABLE_DIMS.filter((key) => (breakdowns[key]?.length ?? 0) > 0);
  const initialDim = availableTableDims[0] ?? "model";
  const initialRows = breakdowns[initialDim] ?? [];

  const calPillsHtml = availableCalDims
    .map(
      (key, idx) =>
        `<button type="button" class="pill-btn" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" data-cal-by="${key}">${escapeHtml(t.calPillLabels[key])}</button>`,
    )
    .join("");

  const tableTabsHtml = availableTableDims
    .map(
      (key, idx) =>
        `<button type="button" class="pill-btn" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" data-dim="${key}">${escapeHtml(t.tableTabLabels[key])}</button>`,
    )
    .join("");

  const ssrRowsHtml = renderStaticBreakdownRows(initialRows.slice(0, 5), t);
  const costMixHtml = buildCostMixCard(report, t);
  const anomaliesHtml = buildAnomaliesBlock(anomalies, t);

  const rhythmSide = `<span class="sidenote-title">${escapeHtml(t.ch1SideTitle)}</span>
    <p>${t.ch1AvgDay(escapeHtml(fmtUsd(overview.highlights.avg_per_active_day_cost_usd)), escapeHtml(fmtCompact(overview.highlights.avg_per_active_day_tokens)))}</p>
    ${overview.highlights.peak_day ? `<p>${t.ch1PeakDay(escapeHtml(overview.highlights.peak_day.date), escapeHtml(fmtUsd(overview.highlights.peak_day.adjusted_cost_usd)))}</p>` : ""}
    <p>${escapeHtml(t.ch1InteractTip)}</p>`;

  const spendSide = buildSpendSidenote(report, t);
  const auditSide = `<span class="sidenote-title">${escapeHtml(t.ch3SideTitle)}</span>
    <p>${escapeHtml(t.ch3SideP1)}</p>
    <p>${escapeHtml(t.ch3SideP2Prefix)}<code>cchistory-lite stats --anomalies</code>${escapeHtml(t.ch3SideP2Or)}<code>cchistory-lite trace &lt;session&gt;</code>${escapeHtml(t.ch3SideP2Suffix)}</p>`;

  const shownCount = Math.min(5, initialRows.length);
  const ssrFooterText = `${t.client.showingOf[0]}${shownCount}${t.client.showingOf[1]}${initialRows.length}${t.client.showingOf[2]}`;

  const primaryCalendar =
    report.calendars.source ??
    report.calendars.model ??
    report.calendars.project ??
    Object.values(report.calendars)[0];
  const calRangeNote =
    report.period.clamped_to_max_year && report.period.calendar_start_date && report.period.calendar_end_date
      ? `<p class="figure-caption">${escapeHtml(`${t.sideClamped} (${report.period.calendar_start_date} → ${report.period.calendar_end_date})`)}</p>`
      : "";
  const calActiveDays = primaryCalendar?.highlights.active_days ?? overview.highlights.active_days;

  return `
  <section class="chapter" id="rhythm">
    <div class="story-row">
      <div class="story-main">
        <div class="chapter-num">${escapeHtml(t.chapterPrefix(1))}</div>
        <h2 class="chapter-title">${escapeHtml(t.ch1Title)}</h2>
        <p class="chapter-takeaway">${escapeHtml(narrative.rhythm_note)}</p>

        <div id="focus-bar" class="focus-bar" role="status">
          <span id="focus-bar-label"></span>
          <button type="button" id="focus-clear-btn" class="focus-clear-btn">${escapeHtml(t.focusClearBtn)}</button>
        </div>

        <article class="figure-card">
          <div class="figure-head">
            <h3 class="figure-title">${escapeHtml(t.calTitle)}</h3>
            <div id="cal-by-pills" class="pill-group" role="tablist" aria-label="${escapeHtml(t.calTitle)}">${calPillsHtml}</div>
          </div>
          ${calRangeNote}
          <div class="cal-scroll">
            <div id="cal-canvas"><p class="figure-caption">${escapeHtml(t.calNoJs(calActiveDays))}</p></div>
          </div>
          <div id="cal-legend" class="cal-legend"></div>
        </article>

        <article class="figure-card">
          <div class="figure-head">
            <h3 class="figure-title">${escapeHtml(t.monthlyTitle)}</h3>
            <span class="figure-caption" style="margin:0">${escapeHtml(t.monthlyCount(report.monthly_trend.length))}</span>
          </div>
          <div id="monthly-chart"><p class="figure-caption">${escapeHtml(t.monthlyNoJs)}</p></div>
        </article>

        <article class="figure-card">
          <div class="figure-head">
            <h3 class="figure-title">${escapeHtml(t.hourlyTitle)}</h3>
            <span class="figure-caption" style="margin:0">${escapeHtml(report.timezone)}</span>
          </div>
          <div id="hourly-chart"><p class="figure-caption">${escapeHtml(t.hourlyNoJs)}</p></div>
        </article>
      </div>
      <aside class="sidenote" aria-label="${escapeHtml(t.ch1SideTitle)}">${rhythmSide}</aside>
    </div>
  </section>

  <section class="chapter" id="spend">
    <div class="story-row">
      <div class="story-main">
        <div class="chapter-num">${escapeHtml(t.chapterPrefix(2))}</div>
        <h2 class="chapter-title">${escapeHtml(t.ch2Title)}</h2>
        <p class="chapter-takeaway">${escapeHtml(narrative.mix_note)}</p>

        ${costMixHtml}

        <article class="figure-card">
          <div class="figure-head">
            <h3 class="figure-title">${escapeHtml(t.breakdownTitle)}</h3>
            <div id="dim-tabs" class="pill-group" role="tablist" aria-label="${escapeHtml(t.breakdownTitle)}">${tableTabsHtml}</div>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>${escapeHtml(t.thEntity)}</th>
                  <th class="num">${escapeHtml(t.thAdjusted)}</th>
                  <th class="num">${escapeHtml(t.thTokens)}</th>
                  <th class="num">${escapeHtml(t.thCacheHit)}</th>
                  <th class="num">${escapeHtml(t.thCalls)}</th>
                  <th class="num">${escapeHtml(t.thShare)}</th>
                </tr>
              </thead>
              <tbody id="breakdown-tbody">${ssrRowsHtml}</tbody>
            </table>
          </div>
          <div class="table-footer">
            <span id="breakdown-count">${escapeHtml(ssrFooterText)}</span>
            <button type="button" id="breakdown-toggle" class="table-toggle-btn"${initialRows.length <= 5 ? ' style="display:none"' : ""}>${escapeHtml(`${t.client.showAllPrefix}${initialRows.length}${t.client.showAllSuffix}`)}</button>
          </div>
        </article>
      </div>
      <aside class="sidenote" aria-label="${escapeHtml(t.ch2SideTitle)}">${spendSide}</aside>
    </div>
  </section>

  <section class="chapter" id="audit">
    <div class="story-row">
      <div class="story-main">
        <div class="chapter-num">${escapeHtml(t.chapterPrefix(3))}</div>
        <h2 class="chapter-title">${escapeHtml(t.ch3Title)}</h2>
        <p class="chapter-takeaway">${escapeHtml(narrative.anomaly_note)}</p>
        ${anomaliesHtml}
      </div>
      <aside class="sidenote" aria-label="${escapeHtml(t.ch3SideTitle)}">${auditSide}</aside>
    </div>
  </section>`;
}

export function buildInventoryChapter(
  report: UsageAuditReportPayload,
  inventory: ReportInventorySection,
  chapterIndex: number,
  t: ReportUiStrings,
): string {
  const activeAgents = inventory.agents.filter((a) => a.installed || a.configured || a.active_in_window);
  const agentChips = activeAgents.length > 0
    ? activeAgents
        .map((a) => {
          const status = a.active_in_window ? t.invAgentActive(a.session_count ?? 0) : a.configured ? t.invAgentConfigured : t.invAgentInstalled;
          return `<span class="agent-chip"><span class="agent-dot${a.active_in_window ? " is-active" : ""}"></span><strong>${escapeHtml(a.display_name)}</strong><span>${escapeHtml(status)}</span></span>`;
        })
        .join("")
    : `<p class="figure-caption">${escapeHtml(t.invNoAgents)}</p>`;

  const mcpRows = inventory.mcp_servers.length > 0
    ? inventory.mcp_servers
        .map((m) => {
          const badge = !m.enabled
            ? `<span class="sev-pill sev-low">${escapeHtml(t.invMcpDisabled)}</span>`
            : m.used_in_window
              ? `<span class="sev-pill sev-ok">${escapeHtml(t.fmtCalls(m.call_count ?? 0))}</span>`
              : m.used_in_window === false
                ? `<span class="sev-pill sev-medium">${escapeHtml(t.invMcpUnused(inventory.window))}</span>`
                : `<span class="sev-pill sev-low">${escapeHtml(t.invMcpNotCorrelated)}</span>`;
          return `<tr>
            <td class="row-label">${escapeHtml(m.server_id)}</td>
            <td>${escapeHtml(m.client)}</td>
            <td>${escapeHtml(m.scope)} · ${escapeHtml(m.transport)}</td>
            <td class="num">${badge}</td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="4" style="color:var(--ink-muted)">${escapeHtml(t.invMcpEmpty)}</td></tr>`;

  const startupRows = inventory.startup_contexts.length > 0
    ? `<article class="figure-card">
        <div class="figure-head"><h3 class="figure-title">${escapeHtml(t.invStartupTitle)}</h3></div>
        <div class="table-scroll"><table class="data-table">
          <thead><tr><th>${escapeHtml(t.invThAgent)}</th><th class="num">${escapeHtml(t.invThEstTokens)}</th><th class="num">${escapeHtml(t.invThBytes)}</th><th class="num">${escapeHtml(t.invThFiles)}</th></tr></thead>
          <tbody>${inventory.startup_contexts
            .map(
              (s) =>
                `<tr><td class="row-label">${escapeHtml(s.display_name)}</td><td class="num">${s.estimated_tokens.toLocaleString("en-US")}</td><td class="num">${s.instruction_bytes.toLocaleString("en-US")}</td><td class="num">${s.file_count}</td></tr>`,
            )
            .join("")}</tbody>
        </table></div>
      </article>`
    : "";

  const ext = inventory.extension_counts;
  const side = `<span class="sidenote-title">${escapeHtml(t.ch4SideTitle)}</span>
    <p>${escapeHtml(t.ch4SideP1)}</p>
    <p>${escapeHtml(t.ch4SideP2Prefix)}<code>cchistory-lite inventory</code>${escapeHtml(t.ch4SideP2Suffix)}</p>`;

  return `
  <section class="chapter" id="inventory">
    <div class="story-row">
      <div class="story-main">
        <div class="chapter-num">${escapeHtml(t.chapterPrefix(chapterIndex))}</div>
        <h2 class="chapter-title">${escapeHtml(t.ch4Title)}</h2>
        <p class="chapter-takeaway">${escapeHtml(report.narrative.inventory_note ?? "")}</p>

        <article class="figure-card">
          <div class="figure-head"><h3 class="figure-title">${escapeHtml(t.invAgentsTitle)}</h3></div>
          <div class="agent-chips">${agentChips}</div>
          <div class="ext-strip num">
            <span>${escapeHtml(t.invExtLabels.skill)}: <strong>${ext.skill}</strong></span>
            <span>${escapeHtml(t.invExtLabels.rule)}: <strong>${ext.rule}</strong></span>
            <span>${escapeHtml(t.invExtLabels.subagent)}: <strong>${ext.subagent}</strong></span>
            <span>${escapeHtml(t.invExtLabels.plugin)}: <strong>${ext.plugin}</strong></span>
            <span>${escapeHtml(t.invExtLabels.hook)}: <strong>${ext.hook}</strong></span>
          </div>
        </article>

        <article class="figure-card">
          <div class="figure-head">
            <h3 class="figure-title">${escapeHtml(t.invMcpTitle)}</h3>
            <span class="figure-caption" style="margin:0">${escapeHtml(t.invMcpWindow(inventory.window))}</span>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>${escapeHtml(t.invThServer)}</th><th>${escapeHtml(t.invThClient)}</th><th>${escapeHtml(t.invThScope)}</th><th class="num">${escapeHtml(t.invThActivity)}</th></tr></thead>
              <tbody>${mcpRows}</tbody>
            </table>
          </div>
        </article>

        ${startupRows}
      </div>
      <aside class="sidenote" aria-label="${escapeHtml(t.ch4SideTitle)}">${side}</aside>
    </div>
  </section>`;
}

function buildSpendSidenote(report: UsageAuditReportPayload, t: ReportUiStrings): string {
  const { overview } = report;
  const parts = [`<span class="sidenote-title">${escapeHtml(t.ch2SideTitle)}</span>`];
  parts.push(
    `<p>${t.ch2CacheSummary(escapeHtml(fmtCompact(overview.cache_read_input_tokens)), escapeHtml(fmtCompact(overview.cache_creation_input_tokens)), escapeHtml(fmtCompact(overview.output_tokens)))}</p>`,
  );
  if (overview.role_split && (overview.role_split.main.call_count > 0 || overview.role_split.subagents.call_count > 0)) {
    const rs = overview.role_split;
    parts.push(
      `<p>${t.ch2RoleSummary(escapeHtml(fmtUsd(rs.main.adjusted_cost_usd)), rs.main.call_count, escapeHtml(fmtUsd(rs.subagents.adjusted_cost_usd)), rs.subagents.call_count)}</p>`,
    );
  }
  return parts.join("");
}

function buildCostMixCard(report: UsageAuditReportPayload, t: ReportUiStrings): string {
  const { cost_mix: mix, cache_distribution: cd } = report.overview;
  const segments = [
    { label: t.mixFreshInput, usd: mix.input_usd, share: mix.input_share, color: "var(--mix-input)" },
    { label: t.mixCacheRead, usd: mix.cache_read_usd, share: mix.cache_read_share, color: "var(--mix-cache-read)" },
    { label: t.mixCacheWrite, usd: mix.cache_write_usd, share: mix.cache_write_share, color: "var(--mix-cache-write)" },
    { label: t.mixOutput, usd: mix.output_usd, share: mix.output_share, color: "var(--mix-output)" },
    { label: t.mixReasoning, usd: mix.reasoning_usd, share: mix.reasoning_share, color: "var(--mix-reasoning)" },
  ];
  const barSegs = segments
    .filter((s) => s.share > 0.001)
    .map((s) => `<span class="mix-seg" style="width:${(s.share * 100).toFixed(2)}%;background:${s.color}" title="${escapeHtml(s.label)}: ${escapeHtml(fmtUsd(s.usd))}"></span>`)
    .join("");
  const legendItems = segments
    .filter((s) => s.usd > 0 || s.label !== t.mixReasoning)
    .map(
      (s) =>
        `<div class="mix-item"><span class="swatch" style="background:${s.color}"></span><span>${escapeHtml(s.label)} · <strong class="num">${escapeHtml(fmtUsd(s.usd))}</strong> (${Math.round(s.share * 100)}%)</span></div>`,
    )
    .join("");

  const healthy = cd?.buckets.find((b) => b.bucket === "healthy");
  const degraded = cd?.buckets.find((b) => b.bucket === "degraded");
  const miss = cd?.buckets.find((b) => b.bucket === "cold_or_miss");
  const cacheStrip = cd && cd.evaluated_call_count > 0
    ? `<div class="cache-buckets">
        <div class="cache-bucket"><div class="cache-bucket-label">${escapeHtml(t.bucketHealthy)}</div><div class="cache-bucket-val num">${escapeHtml(t.fmtCalls(healthy?.call_count ?? 0))}</div></div>
        <div class="cache-bucket"><div class="cache-bucket-label">${escapeHtml(t.bucketDegraded)}</div><div class="cache-bucket-val num">${escapeHtml(t.fmtCalls(degraded?.call_count ?? 0))}</div></div>
        <div class="cache-bucket"><div class="cache-bucket-label">${escapeHtml(t.bucketMiss)}</div><div class="cache-bucket-val num">${escapeHtml(t.fmtCalls(miss?.call_count ?? 0))}</div></div>
        <div class="cache-bucket"><div class="cache-bucket-label">${escapeHtml(t.bucketZero)}</div><div class="cache-bucket-val num">${escapeHtml(t.fmtCalls(miss?.zero_hit_call_count ?? 0))}</div></div>
      </div>`
    : "";

  return `<article class="figure-card">
    <div class="figure-head"><h3 class="figure-title">${escapeHtml(t.costMixTitle)}</h3></div>
    <div class="mix-bar" role="img" aria-label="${escapeHtml(t.costMixTitle)}">${barSegs}</div>
    <div class="mix-legend">${legendItems}</div>
    ${cacheStrip}
  </article>`;
}

function renderStaticBreakdownRows(rows: readonly ReportBreakdownRow[], t: ReportUiStrings): string {
  if (rows.length === 0) {
    return `<tr><td colspan="6" style="color:var(--ink-muted)">${escapeHtml(t.client.noRows)}</td></tr>`;
  }
  return rows
    .map((row) => {
      const sharePct = Math.round((row.cost_share > 0 ? row.cost_share : row.token_share) * 100);
      const hitText = row.cache_hit_ratio !== null ? `${Math.round(row.cache_hit_ratio * 100)}%` : "—";
      return `<tr class="is-interactive" data-row-key="${escapeHtml(row.key)}" data-row-label="${escapeHtml(row.label)}">
        <td class="row-label">${escapeHtml(row.label)}</td>
        <td class="num">${escapeHtml(fmtUsd(row.adjusted_cost_usd))}</td>
        <td class="num">${escapeHtml(fmtCompact(row.total_tokens))}</td>
        <td class="num">${escapeHtml(hitText)}</td>
        <td class="num">${row.calls.toLocaleString("en-US")}</td>
        <td class="num"><span class="share-bar-wrap"><span class="share-track"><span class="share-fill" style="width:${Math.max(2, Math.min(100, sharePct))}%"></span></span><span>${sharePct}%</span></span></td>
      </tr>`;
    })
    .join("");
}

function buildAnomaliesBlock(anomalies: UsageAuditReportPayload["anomalies"], t: ReportUiStrings): string {
  if (anomalies.length === 0) {
    return `<div class="calm-ok-card"><strong>${escapeHtml(t.anomCleanTitle)}</strong> ${escapeHtml(t.anomCleanBody)}</div>`;
  }
  const items = anomalies
    .map((item) => {
      const sevCls = item.severity === "high" ? "sev-high" : item.severity === "medium" ? "sev-medium" : "sev-low";
      const sevText = t.sevLabels[item.severity] ?? item.severity;
      const impact = item.impact_usd !== undefined && item.impact_usd > 0
        ? fmtUsd(item.impact_usd)
        : item.impact_tokens !== undefined && item.impact_tokens > 0
          ? `${fmtCompact(item.impact_tokens)} tok`
          : "";
      const timePart = item.timestamp ? ` · ${item.timestamp}` : "";
      return `<article class="anomaly-card">
        <div>
          <div class="anomaly-head"><span class="sev-pill ${sevCls}">${escapeHtml(sevText)}</span>${escapeHtml(item.headline)}</div>
          <div class="anomaly-detail">${escapeHtml(item.detail)}${escapeHtml(timePart)}</div>
        </div>
        ${impact ? `<div class="anomaly-impact num">${escapeHtml(impact)}</div>` : ""}
      </article>`;
    })
    .join("");
  return `<div class="anomaly-list">${items}</div>`;
}
