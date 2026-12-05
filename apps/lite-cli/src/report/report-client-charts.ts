/**
 * Role: Browser-side SVG chart renderers (53-week calendar micro-treemap, monthly
 * spend trend, and 24-hour local rhythm) spliced into the report client IIFE.
 * Out of scope: Report client state, hash sync, and breakdown table (report-client.ts).
 */

export const REPORT_CLIENT_CHARTS_JS = `
  function renderCalendar() {
    const host = document.getElementById("cal-canvas");
    const legendEl = document.getElementById("cal-legend");
    const pillsEl = document.getElementById("cal-by-pills");
    if (!host) return;
    const cal = report.calendars && report.calendars[state.by];
    if (!cal || !cal.days || cal.days.length === 0) {
      host.innerHTML = '<p class="figure-caption">' + esc(T.calEmpty) + "</p>";
      if (legendEl) legendEl.innerHTML = "";
      return;
    }

    if (pillsEl) {
      pillsEl.querySelectorAll("[data-cal-by]").forEach((btn) => {
        btn.setAttribute("aria-selected", String(btn.getAttribute("data-cal-by") === state.by));
      });
    }

    const weeks = Math.max(1, cal.week_count || Math.ceil(cal.days.length / 7));
    const cell = 11;
    const gap = 2.5;
    const step = cell + gap;
    const leftPad = 32;
    const topPad = 20;
    const width = Math.round(leftPad + weeks * step + 8);
    const height = Math.round(topPad + 7 * step + 6);

    const monthMarks = [];
    const seenMonths = new Set();
    for (const day of cal.days) {
      if (!day.in_range) continue;
      const ym = day.date.slice(0, 7);
      if (seenMonths.has(ym)) continue;
      seenMonths.add(ym);
      const mIdx = Number(ym.slice(5, 7)) - 1;
      monthMarks.push({ col: day.week_index, label: (T.months && T.months[mIdx]) || ym });
    }

    const focusActive = Boolean(state.focusKey);
    const daySvg = [];
    const dayByDate = new Map();

    for (const day of cal.days) {
      dayByDate.set(day.date, day);
      const x = leftPad + day.week_index * step;
      const y = topPad + day.weekday * step;
      if (!day.in_range) continue;
      const active = day.call_count > 0;
      const slices = (day.top_categories && day.top_categories.length > 0) ? day.top_categories : [];
      const matchesFocus = !focusActive || slices.some((s) => s.key === state.focusKey);
      const cls = "cal-day" + (focusActive && !matchesFocus ? " is-dimmed" : "");

      if (!active) {
        daySvg.push(
          '<rect class="' + cls + '" data-date="' + esc(day.date) + '" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) +
            '" width="' + cell + '" height="' + cell + '" rx="2.5" fill="var(--cal-empty)"/>',
        );
        continue;
      }

      const alpha = LEVEL_ALPHA[Math.max(1, Math.min(4, day.intensity_level || 1))];
      const parts = [];
      let cursor = 0;
      const totalShare = slices.reduce((sum, s) => sum + Math.max(0, s.share || 0), 0) || 1;
      for (let i = 0; i < Math.min(3, slices.length); i += 1) {
        const s = slices[i];
        const w = i === Math.min(3, slices.length) - 1 ? cell - cursor : Math.max(1.5, (s.share / totalShare) * cell);
        const color = SLOT_COLORS[s.color_slot] || SLOT_COLORS[2];
        parts.push(
          '<rect x="' + (x + cursor).toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(0.5, w).toFixed(1) +
            '" height="' + cell + '" rx="' + (slices.length === 1 ? "2.5" : "1.2") + '" fill="' + color +
            '" fill-opacity="' + alpha.toFixed(2) + '"/>',
        );
        cursor += w;
      }
      if (parts.length === 0) {
        parts.push(
          '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + cell + '" height="' + cell +
            '" rx="2.5" fill="' + SLOT_COLORS[0] + '" fill-opacity="' + alpha.toFixed(2) + '"/>',
        );
      }
      const stroke = focusActive && matchesFocus ? ' stroke="#1c1917" stroke-width="1.2"' : "";
      daySvg.push(
        '<g class="' + cls + '" tabindex="0" role="button" aria-label="' + esc(day.date + " " + fmtUsd(day.adjusted_cost_usd)) +
          '" data-date="' + esc(day.date) + '">' + parts.join("") +
          '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + cell + '" height="' + cell +
          '" rx="2.5" fill="transparent"' + stroke + "/></g>",
      );
    }

    const weekdayTicks = [
      { row: 0, text: (T.weekdays && T.weekdays[0]) || "Mon" },
      { row: 2, text: (T.weekdays && T.weekdays[1]) || "Wed" },
      { row: 4, text: (T.weekdays && T.weekdays[2]) || "Fri" },
    ];
    let lastLabelX = -100;
    const monthText = monthMarks.map((m) => {
      const x = leftPad + m.col * step;
      if (x - lastLabelX < 28) return "";
      lastLabelX = x;
      return '<text x="' + x.toFixed(1) + '" y="12" fill="#57534e" font-size="11.5" font-weight="500">' + esc(m.label) + "</text>";
    }).join("");
    const dayTicks = weekdayTicks.map((t) =>
      '<text x="0" y="' + (topPad + t.row * step + 9).toFixed(1) + '" fill="#57534e" font-size="11">' + t.text + "</text>",
    ).join("");

    host.innerHTML =
      '<svg class="cal-svg" viewBox="0 0 ' + width + " " + height + '" role="img" aria-label="Annual coding activity calendar">' +
      monthText + dayTicks + daySvg.join("") + "</svg>";

    const showDay = (el, clientX, clientY) => {
      const date = el.getAttribute("data-date");
      const day = dayByDate.get(date);
      if (!day) return;
      const cats = (day.top_categories || []).slice(0, 3).map((s) =>
        '<div class="tt-row"><span>' + esc(s.label) + "</span><strong>" + Math.round((s.share || 0) * 100) + "%</strong></div>",
      ).join("");
      const html =
        '<div class="tt-title">' + esc(day.date) + "</div>" +
        '<div class="tt-row"><span>' + esc(T.ttAdjSpend) + "</span><strong>" + fmtUsd(day.adjusted_cost_usd) + "</strong></div>" +
        '<div class="tt-row"><span>' + esc(T.ttTokens) + "</span><strong>" + fmtInt(day.total_tokens) + "</strong></div>" +
        '<div class="tt-row"><span>' + esc(T.ttCallsCache) + "</span><strong>" + day.call_count + " · " + fmtPct(day.cache_hit_ratio) + "</strong></div>" +
        cats;
      showTooltip(html, clientX, clientY);
    };

    host.querySelectorAll(".cal-day").forEach((el) => {
      el.addEventListener("mouseenter", (ev) => showDay(el, ev.clientX, ev.clientY));
      el.addEventListener("mousemove", (ev) => showDay(el, ev.clientX, ev.clientY));
      el.addEventListener("mouseleave", hideTooltip);
      el.addEventListener("focus", () => {
        const r = el.getBoundingClientRect();
        showDay(el, r.left + r.width / 2, r.top);
      });
      el.addEventListener("blur", hideTooltip);
      const activate = () => {
        const day = dayByDate.get(el.getAttribute("data-date"));
        const top = day && day.top_categories && day.top_categories[0];
        if (top && top.key !== "__other__") toggleFocus(top.key, top.label, state.by);
      };
      el.addEventListener("click", activate);
      el.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); activate(); }
      });
    });

    if (legendEl) {
      legendEl.innerHTML = (cal.categories || []).map((cat) => {
        const color = SLOT_COLORS[cat.color_slot] || SLOT_COLORS[2];
        const activeCls = state.focusKey === cat.key ? " is-active" : "";
        const disabledAttr = cat.is_other ? ' data-other="1"' : "";
        return (
          '<button type="button" class="legend-chip' + activeCls + '" data-cat-key="' + esc(cat.key) +
          '" data-cat-label="' + esc(cat.label) + '"' + disabledAttr + ">" +
          '<span class="swatch" style="background:' + color + '"></span>' +
          esc(cat.label) + " (" + Math.round((cat.share || 0) * 100) + "%)</button>"
        );
      }).join("");
      legendEl.querySelectorAll("[data-cat-key]").forEach((btn) => {
        if (btn.getAttribute("data-other") === "1") return;
        btn.addEventListener("click", () => {
          toggleFocus(btn.getAttribute("data-cat-key"), btn.getAttribute("data-cat-label"), state.by);
        });
      });
    }
  }

  function renderMonthlyChart() {
    const host = document.getElementById("monthly-chart");
    if (!host) return;
    const pts = report.monthly_trend || [];
    if (pts.length === 0) {
      host.innerHTML = '<p class="figure-caption">' + esc(T.monthlyEmpty) + "</p>";
      return;
    }
    const W = 680; const H = 180; const padL = 42; const padR = 14; const padT = 22; const padB = 28;
    const plotW = W - padL - padR; const plotH = H - padT - padB;
    const maxVal = Math.max(0.0001, ...pts.map((p) => p.adjusted_cost_usd || p.total_tokens || 0));
    const useTokens = pts.every((p) => p.adjusted_cost_usd === 0);
    const valOf = (p) => (useTokens ? p.total_tokens : p.adjusted_cost_usd);
    const peakVal = Math.max(...pts.map(valOf));
    const slotW = plotW / pts.length;
    const barW = Math.max(4, Math.min(36, slotW * 0.62));
    const labelStep = Math.max(1, Math.ceil(36 / Math.max(1, slotW)));

    const grid = [0, 0.5, 1].map((frac) => {
      const y = padT + plotH * (1 - frac);
      const label = useTokens ? fmtInt(maxVal * frac) : fmtUsd(maxVal * frac);
      return (
        '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) +
        '" stroke="rgba(28,25,23,0.08)" stroke-dasharray="' + (frac === 0 ? "" : "3 3") + '"/>' +
        '<text x="' + (padL - 6) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" fill="#57534e" font-size="11">' +
        esc(label) + "</text>"
      );
    }).join("");

    const bars = pts.map((p, idx) => {
      const v = valOf(p);
      const bh = maxVal > 0 ? Math.max(v > 0 ? 3 : 0, (v / maxVal) * plotH) : 0;
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const y = padT + plotH - bh;
      const isPeak = v > 0 && v === peakVal;
      const fill = isPeak ? "#0066cc" : "#7fa9d6";
      const valText = isPeak ? '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (y - 6).toFixed(1) +
        '" text-anchor="middle" fill="#1c1917" font-size="11" font-weight="600">' +
        esc(useTokens ? fmtInt(v) : fmtUsd(v)) + "</text>" : "";
      const showXLabel = idx % labelStep === 0 || idx === pts.length - 1;
      const xLabel = showXLabel
        ? '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 8) +
          '" text-anchor="middle" fill="#57534e" font-size="11.5">' + esc(p.label) + "</text>"
        : "";
      return (
        '<g class="bar-hit" data-m-idx="' + idx + '">' +
        '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) +
        '" height="' + bh.toFixed(1) + '" rx="4" fill="' + fill + '"/>' + valText +
        xLabel + "</g>"
      );
    }).join("");

    host.innerHTML = '<svg class="chart-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Monthly spend trend">' + grid + bars + "</svg>";
    host.querySelectorAll("[data-m-idx]").forEach((el) => {
      const p = pts[Number(el.getAttribute("data-m-idx"))];
      if (!p) return;
      const show = (ev) => showTooltip(
        '<div class="tt-title">' + esc(p.month) + "</div>" +
        '<div class="tt-row"><span>' + esc(T.ttAdjSpend) + "</span><strong>" + fmtUsd(p.adjusted_cost_usd) + "</strong></div>" +
        '<div class="tt-row"><span>' + esc(T.ttTokens) + "</span><strong>" + fmtInt(p.total_tokens) + "</strong></div>" +
        '<div class="tt-row"><span>' + esc(T.ttActiveDaysCalls) + "</span><strong>" + p.active_days + T.daySuffix + " · " + p.call_count + "</strong></div>" +
        '<div class="tt-row"><span>' + esc(T.ttCacheHit) + "</span><strong>" + fmtPct(p.cache_hit_ratio) + "</strong></div>",
        ev.clientX, ev.clientY,
      );
      el.addEventListener("mouseenter", show);
      el.addEventListener("mousemove", show);
      el.addEventListener("mouseleave", hideTooltip);
    });
  }

  function renderHourlyChart() {
    const host = document.getElementById("hourly-chart");
    if (!host) return;
    const pts = report.hourly_profile || [];
    if (pts.length === 0) return;
    const W = 680; const H = 132; const padL = 16; const padR = 16; const padT = 14; const padB = 26;
    const plotW = W - padL - padR; const plotH = H - padT - padB;
    const useTokens = pts.every((p) => p.adjusted_cost_usd === 0);
    const valOf = (p) => (useTokens ? p.total_tokens : p.adjusted_cost_usd);
    const maxVal = Math.max(0.0001, ...pts.map(valOf));
    const slotW = plotW / 24;
    const barW = Math.max(6, slotW * 0.66);

    const bars = pts.map((p, idx) => {
      const v = valOf(p);
      const bh = v > 0 ? Math.max(3, (v / maxVal) * plotH) : 1.5;
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const y = padT + plotH - bh;
      const isPeak = v > 0 && v === maxVal;
      const fill = v === 0 ? "#ebe6dc" : (isPeak ? "#1d7a52" : "#7cb79c");
      const tick = (idx === 0 || idx === 6 || idx === 12 || idx === 18 || idx === 23)
        ? '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 7) + '" text-anchor="middle" fill="#57534e" font-size="11">' +
          String(idx).padStart(2, "0") + ":00</text>" : "";
      return (
        '<g class="bar-hit" data-h-idx="' + idx + '">' +
        '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) +
        '" height="' + bh.toFixed(1) + '" rx="3" fill="' + fill + '"/>' + tick + "</g>"
      );
    }).join("");

    host.innerHTML = '<svg class="chart-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="24-hour local rhythm">' + bars + "</svg>";
    host.querySelectorAll("[data-h-idx]").forEach((el) => {
      const p = pts[Number(el.getAttribute("data-h-idx"))];
      if (!p) return;
      const show = (ev) => showTooltip(
        '<div class="tt-title">' + esc(p.label) + " (" + esc(report.timezone) + ")</div>" +
        '<div class="tt-row"><span>' + esc(T.ttAdjSpend) + "</span><strong>" + fmtUsd(p.adjusted_cost_usd) + "</strong></div>" +
        '<div class="tt-row"><span>' + esc(T.ttTokensCalls) + "</span><strong>" + fmtInt(p.total_tokens) + " · " + p.call_count + "</strong></div>",
        ev.clientX, ev.clientY,
      );
      el.addEventListener("mouseenter", show);
      el.addEventListener("mousemove", show);
      el.addEventListener("mouseleave", hideTooltip);
    });
  }
`;
