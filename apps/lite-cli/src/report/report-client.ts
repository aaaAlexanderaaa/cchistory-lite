/**
 * Role: Zero-dependency browser runtime embedded in the standalone HTML report.
 * Owns client state, URL hash sync, floating zero-shift tooltip, Focus+Context,
 * breakdown table hydration, and control wiring.
 * Out of scope: SVG calendar/trend/hourly renderers (report-client-charts.ts).
 */
import { REPORT_CLIENT_CHARTS_JS } from "./report-client-charts.js";

export const REPORT_CLIENT_JS = `(() => {
  const dataEl = document.getElementById("report-data");
  if (!dataEl) return;
  let report;
  try { report = JSON.parse(dataEl.textContent || "{}"); } catch { return; }
  const T = report.i18n || {
    months: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
    weekdays: ["周一", "周三", "周五"],
    calEmpty: "No calendar activity.",
    monthlyEmpty: "No monthly data.",
    noRows: "No rows.",
    focusedPrefix: "Focused: ",
    dimNames: { model: "model", source: "source", project: "project", host: "host", role: "role" },
    ttAdjSpend: "Adjusted spend",
    ttTokens: "Tokens",
    ttCallsCache: "Calls · Cache",
    ttActiveDaysCalls: "Active days · Calls",
    ttCacheHit: "Cache hit",
    ttTokensCalls: "Tokens · Calls",
    showingOf: ["Showing ", " of ", ""],
    showTop5: "Show top 5",
    showAllPrefix: "Show all (",
    showAllSuffix: ")",
    daySuffix: "d",
  };

  const CAL_DIMS = ["source", "model", "project", "host", "role"].filter(
    (d) => report.calendars && report.calendars[d] && report.calendars[d].days && report.calendars[d].days.length > 0,
  );
  const TABLE_DIMS = ["model", "source", "project", "host", "role"].filter(
    (d) => report.breakdowns && Array.isArray(report.breakdowns[d]) && report.breakdowns[d].length > 0,
  );
  const SLOT_COLORS = ["#0066cc", "#1d7a52", "#78716c"];
  const LEVEL_ALPHA = [0.16, 0.30, 0.52, 0.76, 0.96];

  const state = {
    by: CAL_DIMS[0] || "source",
    dim: TABLE_DIMS[0] || "model",
    focusKey: null,
    focusLabel: null,
    showAll: false,
  };

  function readHash() {
    const raw = (window.location.hash || "").replace(/^#/, "");
    if (!raw || !raw.includes("=")) return;
    const params = new URLSearchParams(raw);
    const by = params.get("by");
    const dim = params.get("dim");
    const focus = params.get("focus");
    const all = params.get("all");
    if (by && CAL_DIMS.includes(by)) state.by = by;
    if (dim && TABLE_DIMS.includes(dim)) state.dim = dim;
    state.showAll = all === "1";
    if (focus) {
      state.focusKey = focus;
      state.focusLabel = resolveFocusLabel(focus);
    } else {
      state.focusKey = null;
      state.focusLabel = null;
    }
  }

  function writeHash() {
    const params = new URLSearchParams();
    params.set("by", state.by);
    params.set("dim", state.dim);
    if (state.focusKey) params.set("focus", state.focusKey);
    if (state.showAll) params.set("all", "1");
    const next = "#" + params.toString();
    if (window.location.hash !== next) {
      try { history.replaceState(null, "", next); } catch { /* file:// fallback */ }
    }
  }

  function resolveFocusLabel(key) {
    const rows = (report.breakdowns && report.breakdowns[state.dim]) || [];
    const hit = rows.find((r) => r.key === key);
    if (hit) return hit.label;
    const cal = report.calendars && report.calendars[state.by];
    const cat = cal && cal.categories && cal.categories.find((c) => c.key === key);
    return cat ? cat.label : key;
  }

  function fmtUsd(v) {
    if (!Number.isFinite(v)) return "$0.00";
    if (v >= 1000) return "$" + Math.round(v).toLocaleString("en-US");
    if (v >= 0.01) return "$" + v.toFixed(2);
    return v > 0 ? "$" + v.toFixed(4) : "$0.00";
  }

  function fmtInt(v) {
    if (!Number.isFinite(v)) return "0";
    if (v >= 1e9) return (v / 1e9).toFixed(1) + "B";
    if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
    if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
    return String(Math.round(v));
  }

  function fmtPct(v) {
    return v === null || v === undefined || !Number.isFinite(v) ? "—" : Math.round(v * 100) + "%";
  }

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Floating zero-shift tooltip
  const tooltip = document.getElementById("report-tooltip");
  function showTooltip(html, anchorX, anchorY) {
    if (!tooltip) return;
    tooltip.innerHTML = html;
    tooltip.classList.add("is-visible");
    const rect = tooltip.getBoundingClientRect();
    const pad = 12;
    let x = anchorX + 14;
    let y = anchorY - rect.height - 12;
    if (x + rect.width > window.innerWidth - pad) x = Math.max(pad, anchorX - rect.width - 14);
    if (y < pad) y = Math.min(window.innerHeight - rect.height - pad, anchorY + 16);
    tooltip.style.transform = "translate3d(" + Math.round(x) + "px," + Math.round(y) + "px,0)";
  }
  function hideTooltip() {
    if (tooltip) tooltip.classList.remove("is-visible");
  }
  window.addEventListener("scroll", hideTooltip, { passive: true });

  function toggleFocus(key, label, syncDim) {
    if (state.focusKey === key && (!syncDim || state.dim === syncDim)) {
      state.focusKey = null;
      state.focusLabel = null;
    } else {
      state.focusKey = key;
      state.focusLabel = label || key;
      if (syncDim) {
        if (CAL_DIMS.includes(syncDim)) state.by = syncDim;
        if (TABLE_DIMS.includes(syncDim)) state.dim = syncDim;
      }
    }
    writeHash();
    renderAll();
  }

  function clearFocus() {
    if (!state.focusKey) return;
    state.focusKey = null;
    state.focusLabel = null;
    writeHash();
    renderAll();
  }

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      hideTooltip();
      clearFocus();
    }
  });

  function renderFocusBar() {
    const bar = document.getElementById("focus-bar");
    const label = document.getElementById("focus-bar-label");
    if (!bar || !label) return;
    if (state.focusKey) {
      bar.classList.add("is-active");
      const dimLabel = (T.dimNames && T.dimNames[state.by]) || state.by;
      label.textContent = T.focusedPrefix + (state.focusLabel || state.focusKey) + " (" + dimLabel + ")";
    } else {
      bar.classList.remove("is-active");
      label.textContent = "";
    }
  }
${REPORT_CLIENT_CHARTS_JS}
  function renderBreakdownTable() {
    const tbody = document.getElementById("breakdown-tbody");
    const countEl = document.getElementById("breakdown-count");
    const toggleBtn = document.getElementById("breakdown-toggle");
    const tabsEl = document.getElementById("dim-tabs");
    if (!tbody) return;

    if (tabsEl) {
      tabsEl.querySelectorAll("[data-dim]").forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.getAttribute("data-dim") === state.dim));
      });
    }

    const rows = (report.breakdowns && report.breakdowns[state.dim]) || [];
    const shownRows = state.showAll ? rows : rows.slice(0, 5);
    const hasFocus = Boolean(state.focusKey && state.dim === state.by);

    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="color:var(--ink-muted)">' + esc(T.noRows) + "</td></tr>";
    } else {
      tbody.innerHTML = shownRows.map((row) => {
        const isFocused = hasFocus && row.key === state.focusKey;
        const cls = "is-interactive" + (isFocused ? " is-focused" : hasFocus ? " is-dimmed" : "");
        const sharePct = Math.round((row.cost_share > 0 ? row.cost_share : row.token_share) * 100);
        return (
          '<tr class="' + cls + '" tabindex="0" data-row-key="' + esc(row.key) + '" data-row-label="' + esc(row.label) + '">' +
          '<td class="row-label">' + esc(row.label) + "</td>" +
          '<td class="num">' + fmtUsd(row.adjusted_cost_usd) + "</td>" +
          '<td class="num">' + fmtInt(row.total_tokens) + "</td>" +
          '<td class="num">' + fmtPct(row.cache_hit_ratio) + "</td>" +
          '<td class="num">' + row.calls.toLocaleString("en-US") + "</td>" +
          '<td class="num"><span class="share-bar-wrap"><span class="share-track"><span class="share-fill" style="width:' +
          Math.max(2, Math.min(100, sharePct)) + '%"></span></span><span>' + sharePct + "%</span></span></td></tr>"
        );
      }).join("");
    }

    tbody.querySelectorAll("tr[data-row-key]").forEach((tr) => {
      const activate = () => toggleFocus(tr.getAttribute("data-row-key"), tr.getAttribute("data-row-label"), state.dim);
      tr.addEventListener("click", activate);
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); activate(); }
      });
    });

    if (countEl) {
      countEl.textContent = T.showingOf[0] + shownRows.length + T.showingOf[1] + rows.length + T.showingOf[2];
    }
    if (toggleBtn) {
      if (rows.length > 5) {
        toggleBtn.style.display = "inline-flex";
        toggleBtn.textContent = state.showAll ? T.showTop5 : (T.showAllPrefix + rows.length + T.showAllSuffix);
      } else {
        toggleBtn.style.display = "none";
      }
    }
  }

  function renderAll() {
    renderFocusBar();
    renderCalendar();
    renderBreakdownTable();
  }

  const calPills = document.getElementById("cal-by-pills");
  if (calPills) {
    calPills.querySelectorAll("[data-cal-by]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextBy = btn.getAttribute("data-cal-by");
        if (!nextBy || !CAL_DIMS.includes(nextBy)) return;
        state.by = nextBy;
        if (state.focusKey && state.dim !== nextBy) {
          state.focusKey = null;
          state.focusLabel = null;
        }
        writeHash();
        renderAll();
      });
    });
  }

  const dimTabs = document.getElementById("dim-tabs");
  if (dimTabs) {
    dimTabs.querySelectorAll("[data-dim]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextDim = btn.getAttribute("data-dim");
        if (!nextDim || !TABLE_DIMS.includes(nextDim)) return;
        state.dim = nextDim;
        state.showAll = false;
        if (state.focusKey && state.by !== nextDim) {
          state.focusKey = null;
          state.focusLabel = null;
        }
        writeHash();
        renderAll();
      });
    });
  }

  const toggleBtn = document.getElementById("breakdown-toggle");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      state.showAll = !state.showAll;
      writeHash();
      renderBreakdownTable();
    });
  }

  const clearBtn = document.getElementById("focus-clear-btn");
  if (clearBtn) clearBtn.addEventListener("click", clearFocus);

  window.addEventListener("hashchange", () => {
    readHash();
    renderAll();
  });

  readHash();
  renderMonthlyChart();
  renderHourlyChart();
  renderAll();
})();`;
