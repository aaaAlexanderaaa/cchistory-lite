/**
 * Role: Bilingual (`zh` default, `en`) UI copy dictionary for SSR HTML chapters
 * and client-side interactive charts/tooltips in the standalone offline report.
 * Out of scope: Canonical narrative generation (canonical/report-narrative.ts).
 */
import type { ReportBreakdownDimension, ReportLocale, UsageCalendarColorBy } from "@cchistory/domain";

export interface ReportClientStrings {
  months: readonly string[];
  weekdays: readonly [string, string, string];
  calEmpty: string;
  monthlyEmpty: string;
  noRows: string;
  focusedPrefix: string;
  dimNames: Record<ReportBreakdownDimension, string>;
  ttAdjSpend: string;
  ttTokens: string;
  ttCallsCache: string;
  ttActiveDaysCalls: string;
  ttCacheHit: string;
  ttTokensCalls: string;
  showingOf: [string, string, string]; // prefix, middle, suffix -> "{0}{shown}{1}{total}{2}"
  showTop5: string;
  showAllPrefix: string;
  showAllSuffix: string;
  daySuffix: string;
}

export interface ReportUiStrings {
  htmlLang: string;
  titlePrefix: string;
  titleRangeSep: string;
  kicker: string;
  navOverview: string;
  navRhythm: string;
  navSpend: string;
  navAudit: string;
  navInventory: string;
  privacyAnon: string;
  privacyDefault: string;
  metaWindow: string;
  metaTimezone: string;
  metaHosts: string;
  metaSources: string;
  metaScope: string;
  sideMethodTitle: string;
  sideMethodAnon: string;
  sideMethodDefault: string;
  sideClamped: string;
  sideRulesPrefix: string;
  sideUnpricedPrefix: string;
  readStatusHeading: (status: string) => string;
  readStatusFallback: string;
  readStatusReasonsPrefix: string;
  readStatusErr: (n: number) => string;
  readStatusLoss: (n: number) => string;
  readStatusProj: (n: number) => string;
  readStatusUnknownDir: (n: number) => string;
  kpiSpendLabel: string;
  kpiListPrefix: string;
  kpiQuotaPart: (pct: number, limit: number) => string;
  kpiRhythmLabel: string;
  kpiDaysValue: (d: number) => string;
  kpiActiveSub: (pct: number, total: number, streak: number) => string;
  kpiActiveZero: (streak: number) => string;
  kpiCacheLabel: string;
  kpiCacheNA: string;
  kpiCacheSaved: (usd: string) => string;
  kpiCallsLabel: string;
  kpiCallsSub: (calls: number, sessions: number) => string;
  emptyHeading: string;
  emptyHintPrefix: string;
  emptyHintMiddle: string;
  emptyHintSuffix: string;
  chapterPrefix: (idx: number) => string;
  ch1Title: string;
  ch1SideTitle: string;
  ch1AvgDay: (usd: string, tok: string) => string;
  ch1PeakDay: (date: string, usd: string) => string;
  ch1InteractTip: string;
  focusClearBtn: string;
  calTitle: string;
  calNoJs: (days: number) => string;
  monthlyTitle: string;
  monthlyCount: (n: number) => string;
  monthlyNoJs: string;
  hourlyTitle: string;
  hourlyNoJs: string;
  ch2Title: string;
  ch2SideTitle: string;
  ch2CacheSummary: (read: string, write: string, out: string) => string;
  ch2RoleSummary: (mainUsd: string, mainCalls: number, subUsd: string, subCalls: number) => string;
  costMixTitle: string;
  mixFreshInput: string;
  mixCacheRead: string;
  mixCacheWrite: string;
  mixOutput: string;
  mixReasoning: string;
  bucketHealthy: string;
  bucketDegraded: string;
  bucketMiss: string;
  bucketZero: string;
  fmtCalls: (n: number) => string;
  breakdownTitle: string;
  thEntity: string;
  thAdjusted: string;
  thTokens: string;
  thCacheHit: string;
  thCalls: string;
  thShare: string;
  ch3Title: string;
  ch3SideTitle: string;
  ch3SideP1: string;
  ch3SideP2Prefix: string;
  ch3SideP2Or: string;
  ch3SideP2Suffix: string;
  anomCleanTitle: string;
  anomCleanBody: string;
  sevLabels: Record<string, string>;
  ch4Title: string;
  ch4SideTitle: string;
  ch4SideP1: string;
  ch4SideP2Prefix: string;
  ch4SideP2Suffix: string;
  invAgentsTitle: string;
  invNoAgents: string;
  invAgentActive: (sessions: number) => string;
  invAgentConfigured: string;
  invAgentInstalled: string;
  invExtLabels: { skill: string; rule: string; subagent: string; plugin: string; hook: string };
  invMcpTitle: string;
  invMcpWindow: (w: string) => string;
  invMcpEmpty: string;
  invThServer: string;
  invThClient: string;
  invThScope: string;
  invThActivity: string;
  invMcpDisabled: string;
  invMcpUnused: (w: string) => string;
  invMcpNotCorrelated: string;
  invStartupTitle: string;
  invThAgent: string;
  invThEstTokens: string;
  invThBytes: string;
  invThFiles: string;
  colophonLeft: (schema: string, ts: string) => string;
  colophonRight: string;
  calPillLabels: Record<UsageCalendarColorBy, string>;
  tableTabLabels: Record<ReportBreakdownDimension, string>;
  client: ReportClientStrings;
}

const ZH_STRINGS: ReportUiStrings = {
  htmlLang: "zh-CN",
  titlePrefix: "CC History Lite — 年度使用与体检报告",
  titleRangeSep: " 至 ",
  kicker: "年度使用与体检简报",
  navOverview: "总览",
  navRhythm: "节律",
  navSpend: "费用",
  navAudit: "诊断",
  navInventory: "配置",
  privacyAnon: "已匿名 · 无提示词",
  privacyDefault: "无提示词 · 无本地路径",
  metaWindow: "统计窗口：",
  metaTimezone: "时区：",
  metaHosts: "主机：",
  metaSources: "来源：",
  metaScope: "目录范围：",
  sideMethodTitle: "口径与隐私",
  sideMethodAnon: "项目与主机名称已按开销顺序确定性匿名（项目 A…、主机 1…）。所有用户提示词、助手回复、会话标题和本地路径均已剔除。",
  sideMethodDefault: "本报告不包含用户提示词、助手回复、会话标题、本地绝对路径与凭据，仅保留聚合统计与脱敏标签。",
  sideClamped: "日历热力墙展示该窗口最近 366 天；汇总指标、月度趋势与明细表覆盖完整统计范围。",
  sideRulesPrefix: "已生效计价规则：",
  sideUnpricedPrefix: "未定价模型",
  readStatusHeading: (s) => `部分读取覆盖（${s}）`,
  readStatusFallback: "部分数据源未能完成完整校验。",
  readStatusReasonsPrefix: " 原因：",
  readStatusErr: (n) => `${n} 个来源读取失败`,
  readStatusLoss: (n) => `${n} 条解析丢弃告警`,
  readStatusProj: (n) => `${n} 条投影一致性告警`,
  readStatusUnknownDir: (n) => `${n} 个会话缺少目录归属`,
  kpiSpendLabel: "调整后费用",
  kpiListPrefix: "牌价 ",
  kpiQuotaPart: (pct, limit) => ` · 占 $${limit.toFixed(0)} 配额 ${Math.round(pct)}%`,
  kpiRhythmLabel: "活跃节律",
  kpiDaysValue: (d) => `${d} 天`,
  kpiActiveSub: (pct, total, streak) => `占 ${total} 天的 ${pct}% · 最长连活 ${streak} 天`,
  kpiActiveZero: (streak) => `0 个活跃日 · 最长连活 ${streak} 天`,
  kpiCacheLabel: "提示词缓存命中",
  kpiCacheNA: "无数据",
  kpiCacheSaved: (usd) => `较无缓存节省 ${usd}`,
  kpiCallsLabel: "模型调用与 Token",
  kpiCallsSub: (calls, sessions) => `${calls.toLocaleString("en-US")} 次调用 · ${sessions.toLocaleString("en-US")} 个会话`,
  emptyHeading: "当前时间窗口内没有记录",
  emptyHintPrefix: "可尝试运行 ",
  emptyHintMiddle: " 查看全部本机历史，或使用 ",
  emptyHintSuffix: " 合并多主机导出的用量摘要。",
  chapterPrefix: (idx) => `第 0${idx} 章`,
  ch1Title: "年度节律与活跃分布",
  ch1SideTitle: "节律要点",
  ch1AvgDay: (usd, tok) => `活跃日均值：<strong class="num">${usd}</strong>（${tok} tokens）。`,
  ch1PeakDay: (date, usd) => `峰值日：<strong class="num">${date}</strong>（${usd}）。`,
  ch1InteractTip: "点击任意日期格、图例项或明细表行，可跨图表聚焦对应日期；按 Esc 键清除。",
  focusClearBtn: "清除聚焦 (Esc)",
  calTitle: "53 周活跃砖墙",
  calNoJs: (days) => `开启 JavaScript 后可查看交互式 53 周日历热力墙（共 ${days} 个活跃日）。`,
  monthlyTitle: "月度费用趋势",
  monthlyCount: (n) => `共 ${n} 个月`,
  monthlyNoJs: "开启 JavaScript 后渲染月度趋势图。",
  hourlyTitle: "24 小时本地作息分布",
  hourlyNoJs: "开启 JavaScript 后渲染 24 小时分布图。",
  ch2Title: "费用结构、缓存效率与维度拆分",
  ch2SideTitle: "缓存与角色占比",
  ch2CacheSummary: (read, write, out) =>
    `缓存读取 <strong class="num">${read}</strong>，缓存写入 <strong class="num">${write}</strong>，直接输出 <strong class="num">${out}</strong> tokens。`,
  ch2RoleSummary: (mainUsd, mainCalls, subUsd, subCalls) =>
    `主会话 <strong class="num">${mainUsd}</strong>（${mainCalls} 次调用）；委派子代理 <strong class="num">${subUsd}</strong>（${subCalls} 次调用）。`,
  costMixTitle: "五段式费用结构与缓存命中分布",
  mixFreshInput: "新输入",
  mixCacheRead: "缓存读取",
  mixCacheWrite: "缓存写入",
  mixOutput: "输出",
  mixReasoning: "推理",
  bucketHealthy: "高命中 (≥70%)",
  bucketDegraded: "降级 (30–69%)",
  bucketMiss: "冷启动 / 未命中 (<30%)",
  bucketZero: "零命中调用",
  fmtCalls: (n) => `${n.toLocaleString("en-US")} 次调用`,
  breakdownTitle: "多维度用量明细",
  thEntity: "对象",
  thAdjusted: "调整后费用",
  thTokens: "Token",
  thCacheHit: "缓存命中",
  thCalls: "调用数",
  thShare: "占比",
  ch3Title: "异常诊断体检",
  ch3SideTitle: "诊断边界",
  ch3SideP1: "诊断信号仅根据规范化 token 与工具调用指标推导，不包含提示词原文、文件路径或命令参数。",
  ch3SideP2Prefix: "可在本地终端运行 ",
  ch3SideP2Or: " 或 ",
  ch3SideP2Suffix: " 查看逐次调用瀑布流。",
  anomCleanTitle: "未检测到高影响异常。",
  anomCleanBody: "该时间窗口内的缓存命中率、工具重试频率、上下文增量与子代理开销均处于正常区间。",
  sevLabels: { high: "高", medium: "中", low: "低" },
  ch4Title: "本机编程助手与 MCP 配置盘点",
  ch4SideTitle: "隐私保护边界",
  ch4SideP1: "配置盘点已自动剔除配置文件路径、启动命令参数、连接 URL 与环境变量名，确保报告可直接外发分享。",
  ch4SideP2Prefix: "可在本地终端运行 ",
  ch4SideP2Suffix: " 查看脱敏后的 MCP 目标与启动文件树。",
  invAgentsTitle: "检测到的编程助手与扩展数量",
  invNoAgents: "未检测到本机 AI 编程助手配置。",
  invAgentActive: (s) => `活跃 · ${s} 会话`,
  invAgentConfigured: "已配置",
  invAgentInstalled: "已安装",
  invExtLabels: { skill: "技能", rule: "规则", subagent: "子代理", plugin: "插件", hook: "钩子" },
  invMcpTitle: "已配置的 MCP 服务",
  invMcpWindow: (w) => `活跃关联窗口：${w}`,
  invMcpEmpty: "未配置 MCP 服务。",
  invThServer: "服务名",
  invThClient: "所属工具",
  invThScope: "作用域与传输",
  invThActivity: "调用状态",
  invMcpDisabled: "已停用",
  invMcpUnused: (w) => `${w} 内未使用`,
  invMcpNotCorrelated: "未关联记录",
  invStartupTitle: "启动预载指令上下文开销",
  invThAgent: "编程助手",
  invThEstTokens: "预估 Token",
  invThBytes: "字节数",
  invThFiles: "文件数",
  colophonLeft: (schema, ts) => `由 CC History Lite 离线生成 · 契约 <code>${schema}</code> · ${ts} UTC`,
  colophonRight: "零持久化存储 · 零外部请求 · 支持直接打印或另存为 PDF",
  calPillLabels: { source: "来源", model: "模型", project: "项目", host: "主机", role: "角色", mix: "构成", intensity: "强度" },
  tableTabLabels: { model: "模型", source: "来源", project: "项目", host: "主机", role: "角色" },
  client: {
    months: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
    weekdays: ["周一", "周三", "周五"],
    calEmpty: "该时间窗口内无日历活跃记录。",
    monthlyEmpty: "该时间窗口内无月度数据。",
    noRows: "当前维度暂无数据。",
    focusedPrefix: "当前聚焦：",
    dimNames: { model: "模型", source: "来源", project: "项目", host: "主机", role: "角色" },
    ttAdjSpend: "调整后费用",
    ttTokens: "Token 总量",
    ttCallsCache: "调用 · 缓存命中",
    ttActiveDaysCalls: "活跃天 · 调用数",
    ttCacheHit: "缓存命中率",
    ttTokensCalls: "Token · 调用数",
    showingOf: ["显示第 1–", " 项，共 ", " 项"],
    showTop5: "收起至前 5 项",
    showAllPrefix: "展开全部 (",
    showAllSuffix: ")",
    daySuffix: " 天",
  },
};

const EN_STRINGS: ReportUiStrings = {
  htmlLang: "en",
  titlePrefix: "CC History Lite — Annual & Audit Report",
  titleRangeSep: " to ",
  kicker: "Annual & Audit Briefing",
  navOverview: "Overview",
  navRhythm: "Rhythm",
  navSpend: "Spend",
  navAudit: "Audit",
  navInventory: "Inventory",
  privacyAnon: "Anonymized · Prompt-free",
  privacyDefault: "Prompt-free · Path-free",
  metaWindow: "Window: ",
  metaTimezone: "Timezone: ",
  metaHosts: "Hosts: ",
  metaSources: "Sources: ",
  metaScope: "Scope: ",
  sideMethodTitle: "Method & Privacy",
  sideMethodAnon: "Project and host labels are deterministically anonymized (Project A…, Host 1…). User prompts, assistant replies, session titles, and local paths are omitted.",
  sideMethodDefault: "User prompts, assistant replies, session titles, local paths, and credentials are omitted. Only aggregated counts, spend, and sanitized labels are included.",
  sideClamped: "The calendar wall shows the latest 366 days of this window; summary metrics, monthly trend, and breakdown totals reflect the full reporting range.",
  sideRulesPrefix: "Active pricing rules: ",
  sideUnpricedPrefix: "Unpriced models",
  readStatusHeading: (s) => `Partial read coverage (${s})`,
  readStatusFallback: "Some source inputs could not be fully verified.",
  readStatusReasonsPrefix: " Reasons: ",
  readStatusErr: (n) => `${n} source read error(s)`,
  readStatusLoss: (n) => `${n} parse loss warning(s)`,
  readStatusProj: (n) => `${n} projection warning(s)`,
  readStatusUnknownDir: (n) => `${n} session(s) with unknown directory`,
  kpiSpendLabel: "Adjusted Spend",
  kpiListPrefix: "List ",
  kpiQuotaPart: (pct, limit) => ` · ${Math.round(pct)}% of $${limit.toFixed(0)} quota`,
  kpiRhythmLabel: "Active Rhythm",
  kpiDaysValue: (d) => `${d}d`,
  kpiActiveSub: (pct, total, streak) => `${pct}% of ${total}d · longest streak ${streak}d`,
  kpiActiveZero: (streak) => `0 active days · longest streak ${streak}d`,
  kpiCacheLabel: "Prompt Cache Hit",
  kpiCacheNA: "N/A",
  kpiCacheSaved: (usd) => `${usd} saved vs uncached`,
  kpiCallsLabel: "Model Calls & Tokens",
  kpiCallsSub: (calls, sessions) => `${calls.toLocaleString("en-US")} calls · ${sessions.toLocaleString("en-US")} sessions`,
  emptyHeading: "Nothing recorded in this time window",
  emptyHintPrefix: "Try running ",
  emptyHintMiddle: " for full local history, or ",
  emptyHintSuffix: " to merge exported host digests.",
  chapterPrefix: (idx) => `Chapter 0${idx}`,
  ch1Title: "Annual Rhythm & Cadence",
  ch1SideTitle: "Cadence Highlights",
  ch1AvgDay: (usd, tok) => `Average active day: <strong class="num">${usd}</strong> (${tok} tokens).`,
  ch1PeakDay: (date, usd) => `Peak day: <strong class="num">${date}</strong> (${usd}).`,
  ch1InteractTip: "Click any calendar tile, legend item, or breakdown row to cross-highlight matching days. Press Escape to clear.",
  focusClearBtn: "Clear focus (Esc)",
  calTitle: "53-Week Activity Wall",
  calNoJs: (days) => `Enable JavaScript to inspect the interactive 53-week calendar wall (${days} active days).`,
  monthlyTitle: "Monthly Trend",
  monthlyCount: (n) => `${n} month${n === 1 ? "" : "s"}`,
  monthlyNoJs: "Monthly chart hydrates with JavaScript enabled.",
  hourlyTitle: "24-Hour Local Rhythm",
  hourlyNoJs: "Hourly distribution hydrates with JavaScript enabled.",
  ch2Title: "Cost Mix, Caching & Breakdowns",
  ch2SideTitle: "Caching & Role Split",
  ch2CacheSummary: (read, write, out) =>
    `Cache read tokens: <strong class="num">${read}</strong>; cache writes: <strong class="num">${write}</strong>; direct output: <strong class="num">${out}</strong>.`,
  ch2RoleSummary: (mainUsd, mainCalls, subUsd, subCalls) =>
    `Main sessions: <strong class="num">${mainUsd}</strong> (${mainCalls} calls). Delegated subagents: <strong class="num">${subUsd}</strong> (${subCalls} calls).`,
  costMixTitle: "5-Part Cost Mix & Cache Distribution",
  mixFreshInput: "Fresh Input",
  mixCacheRead: "Cache Read",
  mixCacheWrite: "Cache Write",
  mixOutput: "Output",
  mixReasoning: "Reasoning",
  bucketHealthy: "Healthy (≥70%)",
  bucketDegraded: "Degraded (30–69%)",
  bucketMiss: "Cold / Miss (<30%)",
  bucketZero: "Zero-hit calls",
  fmtCalls: (n) => `${n.toLocaleString("en-US")} call${n === 1 ? "" : "s"}`,
  breakdownTitle: "Usage Breakdown",
  thEntity: "Entity",
  thAdjusted: "Adjusted",
  thTokens: "Tokens",
  thCacheHit: "Cache Hit",
  thCalls: "Calls",
  thShare: "Share",
  ch3Title: "Diagnostic Audit",
  ch3SideTitle: "Diagnostic Scope",
  ch3SideP1: "Findings are computed from canonical token and tool-call ratios without exposing prompts, file paths, or command arguments.",
  ch3SideP2Prefix: "Run ",
  ch3SideP2Or: " or ",
  ch3SideP2Suffix: " locally to inspect per-call waterfalls.",
  anomCleanTitle: "No high-impact anomalies detected.",
  anomCleanBody: "Cache hit rates, tool retry loops, context deltas, and subagent ratios remained within normal bounds across this window.",
  sevLabels: { high: "high", medium: "medium", low: "low" },
  ch4Title: "Local Agent & MCP Inventory",
  ch4SideTitle: "Hygiene Guarantee",
  ch4SideP1: "Inventory entries omit config file paths, command arguments, URLs, and environment variable names so this report stays safe to share.",
  ch4SideP2Prefix: "Run ",
  ch4SideP2Suffix: " locally for full redacted MCP targets and startup file trees.",
  invAgentsTitle: "Detected Agent Clients & Extensions",
  invNoAgents: "No local AI coding agent configs detected.",
  invAgentActive: (s) => `active · ${s} sess`,
  invAgentConfigured: "configured",
  invAgentInstalled: "installed",
  invExtLabels: { skill: "Skills", rule: "Rules", subagent: "Subagents", plugin: "Plugins", hook: "Hooks" },
  invMcpTitle: "Configured MCP Servers",
  invMcpWindow: (w) => `Activity window: ${w}`,
  invMcpEmpty: "No MCP servers configured.",
  invThServer: "Server",
  invThClient: "Client",
  invThScope: "Scope & Transport",
  invThActivity: "Activity",
  invMcpDisabled: "disabled",
  invMcpUnused: (w) => `unused (${w})`,
  invMcpNotCorrelated: "not correlated",
  invStartupTitle: "Pre-Launch Instruction Context Footprint",
  invThAgent: "Agent",
  invThEstTokens: "Est. Tokens",
  invThBytes: "Bytes",
  invThFiles: "Files",
  colophonLeft: (schema, ts) => `Generated offline by CC History Lite · Schema <code>${schema}</code> · ${ts} UTC`,
  colophonRight: "Zero store · Zero network requests · Press Print / Save as PDF for archival copy",
  calPillLabels: { source: "Source", model: "Model", project: "Project", host: "Host", role: "Role", mix: "Mix", intensity: "Intensity" },
  tableTabLabels: { model: "Models", source: "Sources", project: "Projects", host: "Hosts", role: "Roles" },
  client: {
    months: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
    weekdays: ["Mon", "Wed", "Fri"],
    calEmpty: "No calendar activity recorded in this window.",
    monthlyEmpty: "No monthly data in this period.",
    noRows: "No rows recorded for this dimension.",
    focusedPrefix: "Focused on ",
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
  },
};

export function getReportStrings(lang: ReportLocale): ReportUiStrings {
  return lang === "en" ? EN_STRINGS : ZH_STRINGS;
}
