/**
 * Role: Terminal ANSI styling, CJK-aware text wrapping, human field formatters,
 * structured CLI output/error emitters, and snapshot reference resolvers.
 * Out of scope: Collection/detail layout assembly and command orchestration.
 */
import process from "node:process";
import { formatRelativeTime, normalizeLocalPathIdentity } from "@cchistory/domain";
import type {
  ProjectIdentity,
  SessionContributionStats,
  SessionProjection,
  SourceStatus,
  UserTurnProjection,
} from "@cchistory/domain";
import {
  AmbiguousReferenceError,
  QueryValidationError,
  ScanGuardAbortedError,
  ScanGuardRefusedError,
  SessionReferenceNotFoundError,
  type LiveHistorySnapshot,
} from "@cchistory/live-runtime";
import {
  COMPACT_JSON_SCHEMA,
  ERROR_JSON_SCHEMA,
  compactPayload,
  type JsonOutputMode,
} from "./json-v2.js";
import { QueryRequestError } from "./query.js";
import { resourceError } from "./resource-errors.js";
import { UsageError, type LiteCliIo } from "./cli-types.js";

export const ANSI = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  blue: "\u001b[34m",
  green: "\u001b[32m",
  magenta: "\u001b[35m",
  white: "\u001b[37m",
} as const;

const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;

export function output(
  io: LiteCliIo,
  jsonMode: JsonOutputMode,
  payload: Record<string, unknown>,
  text: string,
  snapshot: LiveHistorySnapshot | undefined,
  directoryScope?: string,
  includeDiagnostics = false,
): void {
  if (!snapshot) {
    if (jsonMode === "none") {
      io.stdout(shouldColorize(io) ? text : stripAnsi(text));
      return;
    }
    const noLocalPayload =
      jsonMode === "compact"
        ? {
            ...payload,
            schema: COMPACT_JSON_SCHEMA,
            content_trust: "untrusted_history",
            projection_issues: [],
          }
        : {
            ...payload,
            projection_issues: [],
          };
    io.stdout(`${JSON.stringify(noLocalPayload, null, 2)}\n`);
    return;
  }
  const scope = snapshot.getDirectoryScopeDiagnostics(directoryScope);
  if (jsonMode === "none") {
    reportProjectionIssues(snapshot, io);
    reportFormatDriftWarnings(snapshot, io);
    if (scope?.unknown_directory_sessions) io.stderr(`Directory attribution is unknown for ${scope.unknown_directory_sessions} observed sessions; they are excluded from this scoped result. Scope was retained.\n`);
    for (const source of snapshot.data.sources) if (source.error_message) io.stderr(`Source ${source.slot_id}: ${source.error_message}\n`);
    io.stdout(shouldColorize(io) ? text : stripAnsi(text));
    return;
  }
  let selectedPayload: Record<string, unknown>;
  if (jsonMode === "compact") {
    selectedPayload = compactPayload(payload, snapshot);
  } else if (payload.kind === "session_detail" && "full" in payload) {
    const { full: _full, ...canonicalPayload } = payload;
    selectedPayload = canonicalPayload;
  } else {
    selectedPayload = payload;
  }
  const slimDiagnostics: Record<string, unknown> = {};
  if (scope?.unknown_directory_sessions) slimDiagnostics.directory_scope = scope;
  if (snapshot.formatDriftWarnings.length > 0) slimDiagnostics.format_drift = snapshot.formatDriftWarnings;
  const diagnostics = includeDiagnostics
    ? {
        directory_scope: scope,
        sources: snapshot.data.sources,
        loss_audits: snapshot.data.loss_audits,
        ...(snapshot.formatDriftWarnings.length > 0 ? { format_drift: snapshot.formatDriftWarnings } : {}),
      }
    : Object.keys(slimDiagnostics).length > 0
      ? slimDiagnostics
      : undefined;
  io.stdout(`${JSON.stringify({
    ...selectedPayload,
    read: {
      ...snapshot.readIdentity,
      scope: { directory: directoryScope ?? null, source_ids: snapshot.data.sources.map(s => s.id) },
    },
    read_status: snapshot.getReadStatus(directoryScope),
    projection_issues: snapshot.projectionIssues,
    ...(diagnostics ? { diagnostics } : {}),
  }, null, 2)}\n`);
}

export function reportProjectionIssues(snapshot: LiveHistorySnapshot, io: LiteCliIo): void {
  const issues = snapshot.projectionIssues;
  if (issues.length === 0) return;
  io.stderr(`Projection warnings: ${issues.length}\n`);
  for (const issue of issues.slice(0, 5)) {
    io.stderr(`  ! ${issue.entity} ${issue.id}: ${issue.detail}\n`);
  }
  if (issues.length > 5) io.stderr(`  ... ${issues.length - 5} more projection warnings\n`);
}

export function reportFormatDriftWarnings(snapshot: LiveHistorySnapshot, io: LiteCliIo): void {
  const warnings = snapshot.formatDriftWarnings;
  if (warnings.length === 0) return;
  io.stderr(`Format drift warnings: ${warnings.length}\n`);
  for (const warning of warnings.slice(0, 5)) {
    io.stderr(`  ! ${warning.slot_id} [${warning.code}]: ${warning.detail}\n`);
  }
  if (warnings.length > 5) io.stderr(`  ... ${warnings.length - 5} more format drift warnings\n`);
}

export function shouldColorize(io: LiteCliIo): boolean {
  return io.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
}

export function paint(style: string, value: string): string {
  return `${style}${value}${ANSI.reset}`;
}

/**
 * Collection-card field styles. The title is the only bold line and carries
 * green, sitting on the identity line after the model. The identity line holds
 * the source tool in blue and the model in magenta; working directories —
 * including the `cd` target inside a resume command — are white. Counts,
 * timestamps, session ids, and the rest of a resume command stay gray.
 */
export const styleCardTitle = (value: string): string => paint(`${ANSI.bold}${ANSI.green}`, value);
export const styleSource = (value: string): string => paint(ANSI.blue, value);
export const styleModel = (value: string): string => paint(ANSI.magenta, value);
export const styleDirectory = (value: string): string => paint(ANSI.white, value);
export const styleMeta = (value: string): string => paint(ANSI.dim, value);

/** Detail/tree list rows keep their longtime look: gray "- " prefix, plain body. */
export function styleDashRow(line: string): string {
  const dash = line.indexOf("-");
  return dash === -1 ? line : `${styleMeta(line.slice(0, dash + 2))}${line.slice(dash + 2)}`;
}

export interface StyledChunk {
  text: string;
  style?: (value: string) => string;
}

/**
 * `● time · source · model  Title` — title sits on the identity line after the
 * model. The model segment is omitted when unknown. Source then model shrink
 * only when the identity prefix itself exceeds the terminal width; the title
 * wraps onto continuation lines instead of being ellipsized.
 */
export function cardIdentityWithTitle(
  time: string,
  sourceName: string,
  model: string,
  title: string,
  columns: number,
): string[] {
  const prefix = `● ${time} · `;
  let source = sourceName;
  let modelText = model === "-" ? "" : model;
  const identityWidth = (): number =>
    displayWidth(prefix) + displayWidth(source) + (modelText ? 3 + displayWidth(modelText) : 0);
  if (identityWidth() > columns && modelText) {
    modelText = singleLine(modelText, Math.max(8, columns - displayWidth(prefix) - displayWidth(source) - 3));
  }
  if (identityWidth() > columns) {
    const modelWidth = modelText ? 3 + displayWidth(modelText) : 0;
    source = singleLine(source, Math.max(8, columns - displayWidth(prefix) - modelWidth));
  }
  const chunks: StyledChunk[] = [
    { text: prefix, style: styleMeta },
    { text: source, style: styleSource },
  ];
  if (modelText) {
    chunks.push({ text: " · ", style: styleMeta }, { text: modelText, style: styleModel });
  }
  chunks.push({ text: "  " }, { text: title.replace(/\s+/gu, " ").trim(), style: styleCardTitle });
  return wrapStyledChunks(chunks, columns, "", "    ");
}

/**
 * `● time · source · model` — used by turn cards, which keep the prompt on
 * its own line. The model segment is omitted when unknown.
 */
export function cardHeaderLine(time: string, sourceName: string, model: string, columns: number): string {
  const prefix = `● ${time} · `;
  let source = sourceName;
  let modelText = model === "-" ? "" : model;
  const totalWidth = (): number =>
    displayWidth(prefix) + displayWidth(source) + (modelText ? 3 + displayWidth(modelText) : 0);
  if (totalWidth() > columns && modelText) {
    modelText = singleLine(modelText, Math.max(8, columns - displayWidth(prefix) - displayWidth(source) - 3));
  }
  if (totalWidth() > columns) {
    const modelWidth = modelText ? 3 + displayWidth(modelText) : 0;
    source = singleLine(source, Math.max(8, columns - displayWidth(prefix) - modelWidth));
  }
  const modelSegment = modelText ? `${styleMeta(" · ")}${styleModel(modelText)}` : "";
  return `${styleMeta(prefix)}${styleSource(source)}${modelSegment}`;
}

export function renderResumeCommandLines(command: string, columns: number): string[] {
  const match = /^(cd )(.+?)( && )(.+)$/u.exec(command);
  if (!match) {
    return wrapHumanText(command, columns, "  ", "    ").map(styleMeta);
  }
  return wrapStyledChunks(
    [
      { text: `  ${match[1]!}`, style: styleMeta },
      { text: match[2]!, style: styleDirectory },
      { text: `${match[3]!}${match[4]!}`, style: styleMeta },
    ],
    columns,
    "",
    "    ",
  );
}

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, "");
}

export function requireSource(snapshot: LiveHistorySnapshot, ref: string): SourceStatus {
  const value = snapshot.getSource(ref);
  if (!value) throw new UsageError(`Lite source not found: ${ref}.`, "reference_not_found");
  return value;
}

export function requireProject(snapshot: LiveHistorySnapshot, ref: string): ProjectIdentity {
  const value = snapshot.getProject(ref);
  if (!value) throw new UsageError(`Project not found: ${ref}.`, "reference_not_found");
  return value;
}

export function requireSession(snapshot: LiveHistorySnapshot, ref: string): SessionProjection {
  const value = snapshot.getSession(ref);
  if (!value) throw new UsageError(`Session not found: ${ref}.`, "reference_not_found");
  return value;
}

export function requireTurn(snapshot: LiveHistorySnapshot, ref: string): UserTurnProjection {
  const value = snapshot.getTurn(ref);
  if (!value) throw new UsageError(`UserTurn not found: ${ref}.`, "reference_not_found");
  return value;
}

export function formatThrownMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function buildErrorPayload(error: unknown, message = error instanceof Error ? error.message : String(error)): Record<string, unknown> {
  if (error instanceof AmbiguousReferenceError) {
    return {
      schema: ERROR_JSON_SCHEMA,
      kind: "error",
      error: {
        code: "ambiguous_reference",
        message,
        candidates: error.candidateIds.map((id) => ({ id })),
      },
    };
  }
  const code = error instanceof UsageError
    ? error.code
    : error instanceof SessionReferenceNotFoundError
      ? "reference_not_found"
      : error instanceof QueryRequestError || error instanceof QueryValidationError
        ? error.code
        : error instanceof ScanGuardRefusedError
          ? "scan_guard_refused"
          : error instanceof ScanGuardAbortedError
            ? "scan_guard_aborted"
            : "scan_failed";
  return {
    schema: ERROR_JSON_SCHEMA,
    kind: "error",
    error: { code, message, candidates: [], ...resourceError(error), ...(error instanceof QueryValidationError ? { reason: error.reason, operation_id: error.operationId } : {}) },
  };
}

export function renderMeta(entries: ReadonlyArray<readonly [string, string]>): string[] {
  const width = entries.reduce((maximum, [label]) => Math.max(maximum, label.length), 0);
  return entries.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

export function formatDateTime(value: string, now: number): string {
  return `${value} (${formatRelativeTime(value, now)})`;
}

export function formatTokenSummary(
  summary: UserTurnProjection["context_summary"],
  usage: ReturnType<LiveHistorySnapshot["getTurnUsage"]>,
): string {
  if (!usage || usage.total_tokens === undefined) {
    return summary.zero_token_reason ? `0 (${summary.zero_token_reason.replace(/_/gu, " ")})` : "unknown";
  }
  const total = usage.total_tokens;
  const parts = [`${formatNumber(total)} total`];
  if (usage.input_tokens !== undefined) parts.push(`${formatNumber(usage.input_tokens)} in`);
  if (usage.cached_input_tokens !== undefined) parts.push(`${formatNumber(usage.cached_input_tokens)} cached`);
  if (usage.output_tokens !== undefined) parts.push(`${formatNumber(usage.output_tokens)} out`);
  return parts.join(", ");
}

export function formatTurnModel(turn: UserTurnProjection, session: SessionProjection | undefined): string {
  return turn.context_summary.primary_model?.trim() || session?.model?.trim() || "-";
}

export function formatSessionModel(session: SessionProjection, turns: readonly UserTurnProjection[]): string {
  const models = new Set<string>();
  const add = (model: string | undefined): void => {
    const normalized = model?.trim();
    if (normalized && normalized.toLowerCase() !== "unknown") models.add(normalized);
  };
  add(session.model);
  for (const turn of turns) add(turn.context_summary.primary_model);
  if (models.size === 0) return "-";
  if (models.size === 1) return models.values().next().value ?? "-";
  return `mixed (${[...models].join(", ")})`;
}

export function formatTokenTotal(total: number | undefined): string {
  return total === undefined ? "n/a" : formatNumber(total);
}

export function formatToolStats(stats: SessionContributionStats): string {
  if (stats.tool_call_count === 0) return "0 tools";
  return `${stats.tool_call_count} tools (${stats.tool_success_count} ok / ${stats.tool_error_count} err / ${stats.tool_pending_count} pending)`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)}${units[unit]}`;
}

export function foldHome(value: string, homeDir: string): string {
  const normalizedValue = normalizeLocalPathIdentity(value);
  const normalizedHome = normalizeLocalPathIdentity(homeDir);
  if (!normalizedValue || !normalizedHome) return value;
  const comparisonValue = process.platform === "darwin" || process.platform === "win32"
    ? normalizedValue.toLowerCase()
    : normalizedValue;
  const comparisonHome = process.platform === "darwin" || process.platform === "win32"
    ? normalizedHome.toLowerCase()
    : normalizedHome;
  if (comparisonValue === comparisonHome) return "~";
  if (comparisonValue.startsWith(`${comparisonHome}/`)) return `~${normalizedValue.slice(normalizedHome.length)}`;
  return value;
}

export function singleLine(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (displayWidth(normalized) <= maxLength) return normalized;
  if (maxLength <= 1) return "…";
  let width = 0;
  let result = "";
  for (const character of normalized) {
    const characterWidth = isWide(character.codePointAt(0) ?? 0) ? 2 : 1;
    if (width + characterWidth + 1 > maxLength) break;
    result += character;
    width += characterWidth;
  }
  return `${result}…`;
}

export function displayWidth(value: string): number {
  let width = 0;
  for (const character of value) {
    width += isWide(character.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return width;
}

export function wrapHumanText(
  value: string,
  columns: number,
  firstIndent: string,
  continuationIndent: string,
): string[] {
  let remaining = value.replace(/\s+/gu, " ").trim();
  if (!remaining) return [];
  const lines: string[] = [];
  let indent = firstIndent;
  while (remaining) {
    const available = Math.max(1, columns - displayWidth(indent));
    if (displayWidth(remaining) <= available) {
      lines.push(`${indent}${remaining}`);
      break;
    }

    let width = 0;
    let cut = 0;
    let lastSpace = -1;
    for (const [index, character] of Array.from(remaining).entries()) {
      const characterWidth = isWide(character.codePointAt(0) ?? 0) ? 2 : 1;
      if (width + characterWidth > available) break;
      width += characterWidth;
      cut = index + 1;
      if (character === " ") lastSpace = cut - 1;
    }
    const characters = Array.from(remaining);
    const splitAt = lastSpace > 0 ? lastSpace : Math.max(1, cut);
    lines.push(`${indent}${characters.slice(0, splitAt).join("")}`);
    remaining = characters.slice(splitAt).join("").trimStart();
    indent = continuationIndent;
  }
  return lines;
}

export function wrapStyledChunks(
  chunks: readonly StyledChunk[],
  columns: number,
  firstIndent: string,
  continuationIndent: string,
): string[] {
  type Cell = { character: string; style?: (value: string) => string };
  const cells: Cell[] = [];
  for (const chunk of chunks) {
    if (!chunk.text) continue;
    for (const character of chunk.text) {
      cells.push({ character, style: chunk.style });
    }
  }
  if (cells.length === 0) return [];

  const lines: string[] = [];
  let indent = firstIndent;
  let offset = 0;
  while (offset < cells.length) {
    const available = Math.max(1, columns - displayWidth(indent));
    let width = 0;
    let cut = offset;
    let lastSpace = -1;
    while (cut < cells.length) {
      const characterWidth = isWide(cells[cut]!.character.codePointAt(0) ?? 0) ? 2 : 1;
      if (width + characterWidth > available) break;
      width += characterWidth;
      if (cells[cut]!.character === " ") lastSpace = cut;
      cut += 1;
    }
    if (cut === offset) cut = offset + 1;
    else if (cut < cells.length && lastSpace >= offset) cut = lastSpace;
    lines.push(`${indent}${paintCells(cells.slice(offset, cut))}`);
    offset = cut;
    while (offset < cells.length && cells[offset]!.character === " ") offset += 1;
    indent = continuationIndent;
  }
  return lines;
}

function paintCells(cells: ReadonlyArray<{ character: string; style?: (value: string) => string }>): string {
  let result = "";
  let buffer = "";
  let currentStyle: ((value: string) => string) | undefined;
  const flush = (): void => {
    if (!buffer) return;
    result += currentStyle ? currentStyle(buffer) : buffer;
    buffer = "";
  };
  for (const cell of cells) {
    if (cell.style !== currentStyle) {
      flush();
      currentStyle = cell.style;
    }
    buffer += cell.character;
  }
  flush();
  return result;
}

function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3040 && code <= 0x33bf) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  );
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}
