/**
 * Role: Bilingual (`zh` default, `en`) plain-language narrative synthesis for
 * `cchistory-lite-report/v1`.
 * Out of scope: Report aggregation (report.ts) and privacy sanitization (report-sanitize.ts).
 */
import type {
  ReportAnomalyItem,
  ReportBreakdownDimension,
  ReportBreakdownRow,
  ReportHourlyPoint,
  ReportInventorySection,
  ReportLocale,
  ReportNarrativeSummary,
  UsageAuditReportPayload,
} from "@cchistory/domain";
import { formatCompactInt } from "./report-sanitize.js";

export function buildReportNarrative(input: {
  lang: ReportLocale;
  overview: UsageAuditReportPayload["overview"];
  period: UsageAuditReportPayload["period"];
  breakdowns: Record<ReportBreakdownDimension, ReportBreakdownRow[]>;
  hourlyProfile: ReportHourlyPoint[];
  anomalies: ReportAnomalyItem[];
  inventory?: ReportInventorySection;
  hostCount: number;
  sourceCount: number;
}): ReportNarrativeSummary {
  return input.lang === "en" ? buildEnglishNarrative(input) : buildChineseNarrative(input);
}

function buildChineseNarrative(input: {
  overview: UsageAuditReportPayload["overview"];
  period: UsageAuditReportPayload["period"];
  breakdowns: Record<ReportBreakdownDimension, ReportBreakdownRow[]>;
  hourlyProfile: ReportHourlyPoint[];
  anomalies: ReportAnomalyItem[];
  inventory?: ReportInventorySection;
  hostCount: number;
  sourceCount: number;
}): ReportNarrativeSummary {
  const { overview, period, breakdowns, hourlyProfile, anomalies, inventory, hostCount, sourceCount } = input;
  const aggregates = overview.aggregate_entry_count ?? 0;
  if (overview.total_calls === 0 && aggregates === 0) {
    return {
      headline: "该时间窗口内无模型调用记录",
      lead: `${period.start_date || "起始日"} 至 ${period.end_date || "截止日"} 期间，当前筛选条件下未匹配到任何用量事件。`,
      rhythm_note: "可扩大时间范围（--since year 或 --all-time），或通过 --digest 合并多主机摘要查看历史记录。",
      mix_note: "捕获到至少一次模型调用后，这里会展示费用结构与维度拆分。",
      anomaly_note: "空时间窗口未触发诊断检测。",
      ...(inventory
        ? {
            inventory_note: `本机已安装 ${inventory.installed_agent_count} 个编程助手，配置了 ${inventory.mcp_server_count} 个 MCP 服务。`,
          }
        : {}),
    };
  }

  const activeDays = overview.highlights.active_days;
  const hitPct = overview.cache_hit_ratio !== null ? `${(overview.cache_hit_ratio * 100).toFixed(1)}%` : "无数据";
  const headline =
    overview.cache_savings_usd >= 0.01
      ? `活跃 ${activeDays} 天，提示词缓存节省 $${overview.cache_savings_usd.toFixed(2)}`
      : `活跃 ${activeDays} 天，覆盖 ${sourceCount} 个编程助手来源`;

  const lead =
    `${period.start_date} 至 ${period.end_date}，跨 ${hostCount} 台主机、${sourceCount} 个来源共记录 ` +
    `${overview.total_calls.toLocaleString("en-US")} 次模型调用${aggregates ? `、${aggregates} 条汇总记录` : ""}（${formatCompactInt(overview.total_tokens)} tokens），` +
    `调整后费用 $${overview.adjusted_cost_usd.toFixed(2)}（牌价 $${overview.list_cost_usd.toFixed(2)}，缓存命中率 ${hitPct}）。`;

  const peakDay = overview.highlights.peak_day;
  const peakHour = [...hourlyProfile].sort((a, b) => b.adjusted_cost_usd - a.adjusted_cost_usd || b.total_tokens - a.total_tokens)[0];
  const calendarRangeNote =
    period.clamped_to_max_year && period.calendar_start_date && period.calendar_end_date
      ? ` 日历热力墙仅展示最近 366 天（${period.calendar_start_date} 至 ${period.calendar_end_date}）。`
      : "";
  const rhythmNote =
    `最长连续活跃 ${overview.highlights.longest_streak_days} 天` +
    (peakDay ? `；峰值日 ${peakDay.date}（$${peakDay.adjusted_cost_usd.toFixed(2)}，${formatCompactInt(peakDay.total_tokens)} tokens）` : "") +
    (peakHour && peakHour.call_count > 0 ? `；本地最忙时段为 ${peakHour.label}。` : "。") +
    calendarRangeNote;

  const topModel = breakdowns.model[0];
  const topSource = breakdowns.source[0];
  const mixNote = topModel
    ? `开销最高的模型为 ${topModel.label}（$${topModel.adjusted_cost_usd.toFixed(2)}，占总 token 的 ${Math.round(topModel.token_share * 100)}%）` +
      (topSource ? `，工具侧以 ${topSource.label} 为主（占费用 ${Math.round(topSource.cost_share * 100)}%）。` : "。")
    : "以下汇总各模型与来源的用量占比。";

  const anomalyNote =
    anomalies.length > 0
      ? `共识别 ${anomalies.length} 项高优先级诊断信号，涉及缓存骤降、上下文突增、工具重试循环或子代理扇出。`
      : "本周期内未发现高影响缓存骤降、工具重试循环或上下文突增。";

  const inventoryNote = inventory
    ? `本机已安装 ${inventory.installed_agent_count} 个编程助手，配置了 ${inventory.mcp_server_count} 个 MCP 服务` +
      (inventory.unused_mcp_server_count !== null ? `（近 ${inventory.window} 内有 ${inventory.unused_mcp_server_count} 个未使用）。` : "。")
    : undefined;

  return {
    headline,
    lead,
    rhythm_note: rhythmNote,
    mix_note: mixNote,
    anomaly_note: anomalyNote,
    ...(inventoryNote ? { inventory_note: inventoryNote } : {}),
  };
}

function buildEnglishNarrative(input: {
  overview: UsageAuditReportPayload["overview"];
  period: UsageAuditReportPayload["period"];
  breakdowns: Record<ReportBreakdownDimension, ReportBreakdownRow[]>;
  hourlyProfile: ReportHourlyPoint[];
  anomalies: ReportAnomalyItem[];
  inventory?: ReportInventorySection;
  hostCount: number;
  sourceCount: number;
}): ReportNarrativeSummary {
  const { overview, period, breakdowns, hourlyProfile, anomalies, inventory, hostCount, sourceCount } = input;
  const aggregates = overview.aggregate_entry_count ?? 0;
  if (overview.total_calls === 0 && aggregates === 0) {
    return {
      headline: "No recorded model calls in this window",
      lead: `Between ${period.start_date || "start"} and ${period.end_date || "end"}, no usage events matched the active source and time filters.`,
      rhythm_note: "Widen the date range (--since year or --all-time) or merge host digests (--digest) to inspect historical activity.",
      mix_note: "Token and cost breakdowns appear once at least one model call is captured.",
      anomaly_note: "No anomalies were evaluated for an empty window.",
      ...(inventory
        ? {
            inventory_note: `${inventory.installed_agent_count} local agent client${inventory.installed_agent_count === 1 ? "" : "s"} and ${inventory.mcp_server_count} MCP server${inventory.mcp_server_count === 1 ? "" : "s"} configured.`,
          }
        : {}),
    };
  }

  const activeDays = overview.highlights.active_days;
  const hitPct = overview.cache_hit_ratio !== null ? `${(overview.cache_hit_ratio * 100).toFixed(1)}%` : "N/A";
  const headline =
    overview.cache_savings_usd >= 0.01
      ? `${activeDays} active day${activeDays === 1 ? "" : "s"}, $${overview.cache_savings_usd.toFixed(2)} saved by prompt caching`
      : `${activeDays} active day${activeDays === 1 ? "" : "s"} across ${sourceCount} coding-agent source${sourceCount === 1 ? "" : "s"}`;

  const lead =
    `Across ${hostCount} host${hostCount === 1 ? "" : "s"} and ${sourceCount} source${sourceCount === 1 ? "" : "s"} ` +
    `(${period.start_date} to ${period.end_date}), CC History Lite recorded ${overview.total_calls.toLocaleString("en-US")} model calls ` +
    (aggregates ? `and ${aggregates} aggregate record${aggregates === 1 ? "" : "s"} ` : "") +
    `(${formatCompactInt(overview.total_tokens)} tokens) for $${overview.adjusted_cost_usd.toFixed(2)} adjusted spend ` +
    `(list $${overview.list_cost_usd.toFixed(2)}, cache hit ${hitPct}).`;

  const peakDay = overview.highlights.peak_day;
  const peakHour = [...hourlyProfile].sort((a, b) => b.adjusted_cost_usd - a.adjusted_cost_usd || b.total_tokens - a.total_tokens)[0];
  const calendarRangeNote =
    period.clamped_to_max_year && period.calendar_start_date && period.calendar_end_date
      ? ` Calendar heatmap displays the latest 366 days (${period.calendar_start_date} to ${period.calendar_end_date}).`
      : "";
  const rhythmNote =
    `Longest streak: ${overview.highlights.longest_streak_days} day${overview.highlights.longest_streak_days === 1 ? "" : "s"}` +
    (peakDay ? `; peak day ${peakDay.date} ($${peakDay.adjusted_cost_usd.toFixed(2)}, ${formatCompactInt(peakDay.total_tokens)} tok)` : "") +
    (peakHour && peakHour.call_count > 0 ? `; busiest local hour ${peakHour.label}.` : ".") +
    calendarRangeNote;

  const topModel = breakdowns.model[0];
  const topSource = breakdowns.source[0];
  const mixNote = topModel
    ? `Top model ${topModel.label} accounted for ${Math.round(topModel.token_share * 100)}% of tokens ($${topModel.adjusted_cost_usd.toFixed(2)})` +
      (topSource ? `, led on the tool side by ${topSource.label} (${Math.round(topSource.cost_share * 100)}% of spend).` : ".")
    : "Model and source shares are summarized below.";

  const anomalyNote =
    anomalies.length > 0
      ? `${anomalies.length} ranked diagnostic finding${anomalies.length === 1 ? "" : "s"} surfaced from cache drops, context jumps, tool loops, or subagent fanout.`
      : "No high-impact cache misses, tool loops, or context jumps were detected in this period.";

  const inventoryNote = inventory
    ? `${inventory.installed_agent_count} local agent client${inventory.installed_agent_count === 1 ? "" : "s"} and ${inventory.mcp_server_count} MCP server${inventory.mcp_server_count === 1 ? "" : "s"} configured` +
      (inventory.unused_mcp_server_count !== null ? ` (${inventory.unused_mcp_server_count} unused over ${inventory.window}).` : ".")
    : undefined;

  return {
    headline,
    lead,
    rhythm_note: rhythmNote,
    mix_note: mixNote,
    anomaly_note: anomalyNote,
    ...(inventoryNote ? { inventory_note: inventoryNote } : {}),
  };
}
