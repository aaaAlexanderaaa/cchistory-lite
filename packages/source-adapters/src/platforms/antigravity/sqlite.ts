/**
 * Role: Read-only Antigravity per-conversation SQLite and summary seed extraction,
 * selectively loading `step_payload` only for conversation/subagent/unknown steps
 * while preserving opaque evidence for malformed or future records.
 * Out of scope: Summary-based scan planning (`summary-index.ts`, `plan-selection.ts`).
 */
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeLocalPathIdentity, type SessionExecutionRole, type TokenUsageMetrics } from "@cchistory/domain";
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";
import {
  readBudgetedSqliteRows,
  SourceReadBudgetExceededError,
  type SourceReadBudget,
} from "../../core/read-budget.js";
import { indices, message, protobuf, scalar, string, timestamp, type ProtoField } from "./protobuf.js";
import { antigravityNativeId } from "./profiles.js";
import { decodeAntigravityUsage } from "./usage.js";

type SeedRecord = ExtractedSessionSeed["records"][number];
interface Step {
  index: number;
  type: number;
  metadata: ProtoField[];
  executionId?: string;
  generator?: number;
  responseId?: string;
  usage?: TokenUsageMetrics;
  observedAt?: string;
  durationMs?: number;
  record: Record<string, unknown>;
}

const KNOWN_EMPTY_LIFECYCLE_STEP_TYPES = [0, 1, 2, 17, 23, 98, 99, 101, 102, 116] as const;
const KNOWN_EMPTY_LIFECYCLE_STEP_TYPE_SET = new Set<number>(KNOWN_EMPTY_LIFECYCLE_STEP_TYPES);
const SKIP_STEP_PAYLOAD_TYPES_SQL = "0, 1, 2, 17, 23, 98, 99, 101, 102, 116, 132";

/** The schema/field numbers are from Antigravity 2.32.1's installed protobuf
 * descriptors. Generation rows carry explicit step indices, independent of idx;
 * one generation may cover several steps, including a planner and its tools. */
export function extractAntigravitySqliteSeeds(filePath: string, budget?: SourceReadBudget): ExtractedSessionSeed[] {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec("BEGIN");
    const headers = readBudgetedSqliteRows(db, "SELECT cascade_id, trajectory_id FROM trajectory_meta", ["cascade_id", "trajectory_id"], [], budget);
    const cascadeId = text(headers[0]?.cascade_id) ?? path.basename(filePath, ".db");
    const diagnostics: NonNullable<ExtractedSessionSeed["diagnostics"]> = [];
    const records: SeedRecord[] = [];
    const steps: Step[] = [];
    const loss = (code: string, detail: string, severity?: "info" | "warning" | "error") =>
      diagnostics.push({ code: `antigravity_${code}`, detail, ...(severity ? { severity } : {}) });
    // Read trajectory metadata before querying `steps` so `isSubagent` is known
    // and we can avoid fetching multi-MB `step_payload` blobs on tool calls (132)
    // and non-subagent lifecycle rows inside SQLite.
    const trajectory = hasTable(db, "trajectory_metadata_blob")
      ? readBudgetedSqliteRows(db, "SELECT data FROM trajectory_metadata_blob WHERE id = 'main'", ["data"], [], budget)[0]?.data : undefined;
    let cwd: string | undefined;
    let parent: string | undefined;
    let createdAt: string | undefined;
    let executionRole: SessionExecutionRole | undefined;
    let agentName: string | undefined;
    let isSubagent = false;
    try {
      const meta = trajectory ? protobuf(bytes(trajectory)) : [];
      cwd = normalizeLocalPathIdentity(string(message(meta, 1), 1) ?? string(meta, 7));
      const nativeParent = string(meta, 5);
      parent = nativeParent ? antigravityNativeId(filePath, nativeParent) : undefined;
      createdAt = timestamp(meta, 2);
      const nestingDepth = scalar(meta, 17) ?? 0;
      const subagentSpec = message(meta, 8);
      const subagentType = string(subagentSpec, 1);
      const agentScript = message(meta, 4);
      const scriptName = string(agentScript, 1);
      const staticConfig = message(meta, 10);
      // CustomAgentSpec oneof config: field 1 = custom_agent, field 18 = agent_config (declarative custom agent);
      // fields 2 (coding_agent) and 3 (builtin_agent) represent the default built-in agent.
      const hasCustomStaticConfig = staticConfig.some(field => field.number === 1 || field.number === 18);
      isSubagent = Boolean(parent) || nestingDepth > 0 || subagentSpec.length > 0;
      const isCustomAgent = !isSubagent && (Boolean(scriptName) || hasCustomStaticConfig);
      executionRole = isSubagent ? "subagent" : isCustomAgent ? "custom_agent" : undefined;
      agentName = subagentType ?? scriptName;
    } catch {
      loss("invalid_trajectory_metadata", "Malformed trajectory metadata");
      records.push({ pointer: "sqlite:trajectory_metadata_blob:opaque", rawJson: JSON.stringify({
        antigravitySqlite: { trajectoryMetadata: base64(trajectory) },
      }) });
    }
    const stepColumnsInfo = db.prepare("PRAGMA table_info(steps)").all() as Array<{ name?: unknown }>;
    const availableStepCols = new Set(stepColumnsInfo.map(row => String(row.name ?? "")));
    const hasStepStatus = availableStepCols.has("status");
    const hasStepErrorDetails = availableStepCols.has("error_details");
    const stepPayloadExpr =
      `CASE WHEN step_format != 0 OR step_type IN (14, 15, 82) OR (step_type = 101 AND ? = 1) ` +
      `OR step_type NOT IN (${SKIP_STEP_PAYLOAD_TYPES_SQL}) THEN step_payload ELSE NULL END AS step_payload`;
    const stepSelectExprs = [
      "idx",
      "step_type",
      "step_format",
      "metadata",
      stepPayloadExpr,
      ...(hasStepStatus ? ["status"] : []),
      ...(hasStepErrorDetails ? ["error_details"] : []),
    ];
    const stepResultCols = [
      "idx",
      "step_type",
      "step_format",
      "metadata",
      "step_payload",
      ...(hasStepStatus ? ["status"] : []),
      ...(hasStepErrorDetails ? ["error_details"] : []),
    ];
    const stepRows = readBudgetedSqliteRows(
      db,
      `SELECT ${stepSelectExprs.join(", ")} FROM steps ORDER BY idx`,
      stepResultCols,
      [isSubagent ? 1 : 0],
      budget,
      "Antigravity steps",
    );
    const generations = hasTable(db, "gen_metadata")
      ? readBudgetedSqliteRows(db, "SELECT idx, data FROM gen_metadata ORDER BY idx", ["idx", "data"], [], budget, "Antigravity generations") : [];
    if (stepRows.length === 0 && generations.length === 0) return [];
    const loadLazyStepPayload = (stepIndex: number): unknown =>
      readBudgetedSqliteRows(db, "SELECT step_payload FROM steps WHERE idx = ?", ["step_payload"], [stepIndex], budget, "Antigravity step payload")[0]?.step_payload;
    for (const row of stepRows) {
      const index = Number(row.idx);
      let rawPayload: unknown = row.step_payload;
      try {
        const metadata = protobuf(bytes(row.metadata));
        const type = Number(row.step_type);
        const startedAt = timestamp(metadata, 1);
        const completedAt = timestamp(metadata, 8);
        const observedAt = startedAt ?? completedAt;
        const durationMs =
          startedAt && completedAt
            ? (() => {
                const diff = Date.parse(completedAt) - Date.parse(startedAt);
                return Number.isFinite(diff) && diff >= 0 ? diff : undefined;
              })()
            : undefined;
        const executionId = string(metadata, 12);
        const stepStatus = hasStepStatus && typeof row.status === "number" ? row.status : undefined;
        const errorMessage = hasStepErrorDetails ? decodeStepErrorDetails(row.error_details) : undefined;
        let record: Record<string, unknown>;
        try {
          if (Number(row.step_format) !== 0) throw new Error(`Unsupported step format ${row.step_format}`);
          const needsPayload =
            type === 14 ||
            type === 15 ||
            type === 82 ||
            (type === 101 && isSubagent) ||
            (!KNOWN_EMPTY_LIFECYCLE_STEP_TYPE_SET.has(type) && !string(message(metadata, 4), 2));
          if (needsPayload && rawPayload == null) {
            rawPayload = loadLazyStepPayload(index);
          }
          const decodedPayload = needsPayload ? protobuf(bytes(rawPayload)) : undefined;
          record = decodeStep(type, decodedPayload, metadata, index, durationMs, stepStatus, errorMessage, isSubagent);
        } catch (error) {
          if (error instanceof SourceReadBudgetExceededError) throw error;
          if (rawPayload == null) {
            try {
              rawPayload = loadLazyStepPayload(index);
            } catch (lazyError) {
              if (lazyError instanceof SourceReadBudgetExceededError) throw lazyError;
            }
          }
          loss("invalid_step", `Step ${index}: ${error instanceof Error ? error.message : String(error)}`);
          record = { antigravitySqlite: { index, type, format: row.step_format, payload: base64(rawPayload) } };
        }
        const step: Step = { index, type, metadata, observedAt, durationMs, executionId, record };
        steps.push(step);
        try {
          const usage = message(metadata, 9);
          step.usage = decodeAntigravityUsage(usage);
          step.responseId = string(usage, 11);
          if (metadata.some(field => field.number === 20)) step.generator = scalar(message(metadata, 20), 3) ?? 0;
        } catch { loss("invalid_step_usage", `Step ${index} has malformed model usage`); }
      } catch (error) {
        if (error instanceof SourceReadBudgetExceededError) throw error;
        if (rawPayload == null) {
          try {
            rawPayload = loadLazyStepPayload(index);
          } catch (lazyError) {
            if (lazyError instanceof SourceReadBudgetExceededError) throw lazyError;
          }
        }
        loss("invalid_step", `Step ${index}: ${error instanceof Error ? error.message : String(error)}`);
        records.push({ pointer: `sqlite:steps[${index}]:opaque`, rawJson: JSON.stringify({ antigravitySqlite: {
          index, type: row.step_type, format: row.step_format,
          metadata: base64(row.metadata), payload: base64(rawPayload),
        } }) });
      }
    }

    const byIndex = new Map(steps.map(step => [step.index, step]));
    const byResponse = new Map<string, Step>();
    const byGenerator = new Map<number, Step>();
    const uniqueExecution = new Map<string, Step | null>();
    for (const step of steps) {
      if (!step.usage) continue;
      if (step.responseId) byResponse.set(step.responseId, step);
      if (step.generator !== undefined) byGenerator.set(step.generator, step);
      if (step.executionId) uniqueExecution.set(step.executionId, uniqueExecution.has(step.executionId) ? null : step);
    }
    const covered = new Set<number>();
    const models = new Map<number, string>();
    const modelByStep = new Map<number, string>();
    type UsageEntry = { responseId?: string; usage: TokenUsageMetrics; pointer: string; coveredStepIndices: number[]; step?: Step };
    const events = new Map<string, UsageEntry>();
    for (const row of generations) {
      try {
        const fields = protobuf(bytes(row.data));
        const chat = message(fields, 1);
        const model = string(chat, 19) ?? string(chat, 21) ?? string(chat, 22);
        const stepIndices = indices(fields, 2);
        if (model) {
          models.set(Number(row.idx), model);
          for (const index of stepIndices) modelByStep.set(index, model);
          for (const field of chat.filter(field => field.number === 20)) {
            const entry = message([field], 20);
            const value = string(entry, 2);
            if (string(entry, 1) === "last_step_index" && value && /^\d+$/u.test(value)) {
              modelByStep.set(Number(value) + 1, model);
            }
          }
        }
        const stats = message(chat, 4);
        const usage = decodeAntigravityUsage(stats, model);
        if (!usage) continue;
        const response = string(stats, 11);
        const execution = string(fields, 4);
        const candidates = stepIndices.map(i => byIndex.get(i)).filter((step): step is Step => !!step);
        const target = candidates[0] ?? (response ? byResponse.get(response) : undefined) ??
          byGenerator.get(Number(row.idx)) ?? (execution ? uniqueExecution.get(execution) ?? undefined : undefined);
        const pointer = `sqlite:gen_metadata[${row.idx}]`;
        const identity = response ?? target?.responseId;
        const key = identity ? `response:${identity}` : pointer;
        const coveredIndices = stepIndices.length ? stepIndices : target ? [target.index] : [];
        for (const index of coveredIndices) covered.add(index);
        if (!target) loss("unanchored_generation", `Generation ${row.idx} has usage with no resolving step indices or execution ID`, "info");
        const previous = events.get(key);
        events.set(key, { responseId: identity, usage, pointer, step: target ?? previous?.step, coveredStepIndices: [...new Set([...(previous?.coveredStepIndices ?? []), ...coveredIndices])] });
      } catch (error) {
        loss("invalid_generation", `Generation ${row.idx}: ${error instanceof Error ? error.message : String(error)}`);
        records.push({ pointer: `sqlite:gen_metadata[${row.idx}]:opaque`, rawJson: JSON.stringify({
          antigravitySqlite: { generationIndex: row.idx, data: base64(row.data) },
        }) });
      }
    }

    const generationKeys = new Set(events.keys());
    const precedingUsageByExecution = new Map<string, UsageEntry>();
    for (const step of steps) {
      if (!step.usage || covered.has(step.index)) continue;
      const pointer = `sqlite:steps[${step.index}]:usage`;
      const key = step.responseId ? `response:${step.responseId}` : pointer;
      const previous = events.get(key);
      if (previous && generationKeys.has(key)) {
        previous.coveredStepIndices.push(step.index);
        continue;
      }
      // Older tool steps mirrored the planner's exact stats without a response ID.
      const planner = step.executionId ? precedingUsageByExecution.get(step.executionId) : undefined;
      if (!step.responseId && planner && message(step.metadata, 4).length &&
          JSON.stringify(planner.step?.usage) === JSON.stringify(step.usage)) {
        planner.coveredStepIndices.push(step.index);
        continue;
      }
      const model = (step.generator === undefined ? undefined : models.get(step.generator)) ?? modelByStep.get(step.index) ?? step.usage.model;
      const entry = { responseId: step.responseId, usage: { ...step.usage, model }, pointer, step,
        coveredStepIndices: [...(previous?.coveredStepIndices ?? []), step.index] };
      events.set(key, entry);
      if (step.executionId) precedingUsageByExecution.set(step.executionId, entry);
    }
    createdAt ??= steps.find(step => step.observedAt)?.observedAt;
    const updatedAt = [...steps].reverse().find(step => step.observedAt)?.observedAt ?? createdAt;
    const title = steps.map(step => step.record.message).filter(isRecord)
      .find(msg => msg.role === "user")?.content as string | undefined;
    const sessionId = `sess:antigravity:${antigravityNativeId(filePath, cascadeId)}`;
    records.unshift({ pointer: "sqlite:trajectory_meta", observedAt: createdAt, rawJson: JSON.stringify({
      id: sessionId, title, cwd, createdAt, updatedAt,
      parentId: parent, isSidechain: parent ? true : undefined,
      ...(agentName ? { agentId: agentName } : {}),
    }) });
    const eventsByStep = new Map<number, UsageEntry[]>();
    for (const event of events.values()) {
      if (event.step) {
        const entries = eventsByStep.get(event.step.index) ?? [];
        entries.push(event);
        eventsByStep.set(event.step.index, entries);
      } else records.push(usageRecord(event));
    }
    function usageRecord(entry: UsageEntry): SeedRecord {
      const at = entry.step?.observedAt ?? createdAt;
      return { pointer: entry.pointer, observedAt: at, rawJson: JSON.stringify({
        timestamp: at, model: entry.usage.model, usage_only: true, usage: entry.usage,
        antigravity_response_key: entry.responseId ? `${path.dirname(path.dirname(filePath))}:${entry.responseId}` : undefined,
        usage_unassigned: !entry.step, covered_step_indices: entry.coveredStepIndices,
      }) };
    }
    for (const step of steps) {
      if (!step.observedAt) loss("missing_step_timestamp", `Step ${step.index} has no recorded timestamp`, "info");
      const model = (step.generator === undefined ? undefined : models.get(step.generator)) ?? modelByStep.get(step.index);
      records.push({ pointer: `sqlite:steps[${step.index}]`, observedAt: step.observedAt ?? createdAt,
        rawJson: JSON.stringify({ timestamp: step.observedAt, cwd, ...step.record }) });
      if (model) modelByStep.set(step.index, model);
      for (const event of eventsByStep.get(step.index) ?? []) records.push(usageRecord(event));
    }
    if (modelByStep.size) records.push({ pointer: "sqlite:step_models", observedAt: createdAt,
      rawJson: JSON.stringify({ antigravity_step_models: Object.fromEntries(modelByStep) }) });
    return [{
      sessionId,
      title,
      createdAt,
      updatedAt,
      workingDirectory: cwd,
      ...(executionRole ? { executionRole } : {}),
      ...(agentName ? { agentName } : {}),
      records,
      diagnostics,
    }];
  } finally { db.close(); }
}

function decodeStep(
  type: number,
  payload: ProtoField[] | undefined,
  metadata: ProtoField[],
  stepIndex: number,
  durationMs?: number,
  stepStatus?: number,
  errorMessage?: string,
  isSubagent = false,
): Record<string, unknown> {
  if (type === 14) {
    const input = message(payload ?? [], 19);
    // user_response is the literal request; items/query can be rewritten context.
    const content = string(input, 2);
    return { message: { role: content ? "user" : "system", content: content ?? "" } };
  }
  if (type === 15) {
    const planner = message(payload ?? [], 20);
    const content = string(planner, 8) ?? string(planner, 1) ?? "";
    return { message: { role: "assistant", content } };
  }
  if (type === 82) return { message: { role: "assistant", content: string(message(payload ?? [], 94), 2) ?? "" } };
  if (type === 101 && isSubagent) {
    const sysMsg = message(payload ?? [], 114);
    if (string(sysMsg, 3) === "agent_message") {
      const delegatedText = string(message(sysMsg, 4), 4) ?? string(sysMsg, 1);
      if (delegatedText?.trim()) {
        return {
          message: {
            role: "system",
            content: [{ type: "text", origin_kind: "delegated_instruction", text: delegatedText }],
          },
        };
      }
    }
  }
  const call = message(metadata, 4);
  const name = string(call, 2);
  if (name) {
    const callId = string(call, 1) ?? `antigravity-step-${stepIndex}`;
    const content: Record<string, unknown>[] = [{
      type: "tool_use",
      id: callId,
      name,
      input: parseArguments(string(call, 3)),
      step_index: stepIndex,
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    }];
    // CortexStepStatus: 3 = DONE, 5 = CLEARED (historical completed step before compaction),
    // 6 = CANCELED, 7 = ERROR. Status 1/2 (generating/running) stays pending.
    if (stepStatus === 3 || stepStatus === 5) {
      content.push({
        type: "tool_result",
        tool_use_id: callId,
        is_error: false,
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      });
    } else if (stepStatus === 6 || stepStatus === 7) {
      content.push({
        type: "tool_result",
        tool_use_id: callId,
        is_error: true,
        content: errorMessage ?? (stepStatus === 6 ? "Canceled" : "Tool execution failed"),
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      });
    }
    return { message: { role: "assistant", content } };
  }
  // Known lifecycle/context records stay empty system evidence without base64-encoding
  // multi-MB discarded payloads; unknown future types keep their opaque payload for
  // format investigation and trigger the generic parser's unknown-record diagnostic.
  if (KNOWN_EMPTY_LIFECYCLE_STEP_TYPE_SET.has(type)) {
    return { message: { role: "system", content: "" }, antigravitySqlite: { stepType: type } };
  }
  return {
    antigravitySqlite: {
      stepType: type,
      payload: (payload ?? []).map(field => ({ ...field, value: Buffer.isBuffer(field.value) ? field.value.toString("base64") : field.value })),
    },
  };
}

function decodeStepErrorDetails(value: unknown): string | undefined {
  if (!(value instanceof Uint8Array) || value.byteLength === 0) return undefined;
  try {
    const decoded = extractReadableProtoErrorText(protobuf(value), 0);
    if (decoded) return decoded;
  } catch {
    // Fall back to sanitized UTF-8 extraction for non-protobuf error payloads.
  }
  const fallback = sanitizeErrorText(Buffer.from(value).toString("utf8"));
  return fallback || undefined;
}

function extractReadableProtoErrorText(fields: readonly ProtoField[], depth: number): string | undefined {
  const preferredOrder = [2, 3, 1];
  const orderedFields: ProtoField[] = [];
  for (const num of preferredOrder) {
    for (const field of fields) {
      if (field.number === num && Buffer.isBuffer(field.value)) orderedFields.push(field);
    }
  }
  for (const field of fields) {
    if (!preferredOrder.includes(field.number) && Buffer.isBuffer(field.value)) orderedFields.push(field);
  }
  for (const field of orderedFields) {
    const buf = field.value as Buffer;
    if (buf.byteLength === 0) continue;
    const raw = buf.toString("utf8");
    const hasControlBytes = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(raw);
    if (depth < 3 && buf.byteLength >= 2 && (buf[0] === 0x0a || hasControlBytes || raw.includes("\ufffd"))) {
      try {
        const nested = protobuf(buf);
        const parts: string[] = [];
        for (const child of nested) {
          if (!Buffer.isBuffer(child.value) || child.value.byteLength === 0) continue;
          const childText = extractReadableProtoErrorText([child], depth + 1);
          if (childText && !parts.includes(childText)) parts.push(childText);
        }
        if (parts.length > 0) return parts.join(": ");
      } catch {
        // Not a nested protobuf message; fall back to raw UTF-8 when clean.
      }
    }
    if (!hasControlBytes && !raw.includes("\ufffd")) {
      const cleaned = sanitizeErrorText(raw);
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

function sanitizeErrorText(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/gu, " ").replace(/\s+/gu, " ").trim();
}

export function extractAntigravitySummarySeeds(
  filePath: string,
  budget?: SourceReadBudget,
  allowedSessionIds?: readonly string[],
): ExtractedSessionSeed[] {
  const allowedSet = allowedSessionIds !== undefined ? new Set(allowedSessionIds) : undefined;
  if (allowedSet && allowedSet.size === 0) return [];
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec("BEGIN");
    const available = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map(row => row.name));
    const columns = [
      "conversation_id",
      "title",
      "workspace_uris",
      "last_modified_time",
      "parent_conversation_id",
      "nesting_depth",
      "agent_name",
    ]
      .filter(column => available.has(column));
    if (!columns.includes("conversation_id") || !columns.includes("title")) throw new Error("Unsupported Antigravity summary schema");
    return readBudgetedSqliteRows(db, `SELECT ${columns.join(", ")} FROM conversation_summaries`, columns, [], budget)
      .flatMap(row => {
        const id = text(row.conversation_id);
        if (!id) throw new Error("Antigravity summary has no conversation identity");
        const sessionId = `sess:antigravity:${antigravityNativeId(filePath, id)}`;
        if (allowedSet && !allowedSet.has(sessionId)) return [];
        let cwd: string | undefined;
        const diagnostics: NonNullable<ExtractedSessionSeed["diagnostics"]> = [];
        if (text(row.workspace_uris)) {
          try {
            const uris: unknown = JSON.parse(row.workspace_uris as string);
            if (!Array.isArray(uris)) throw new Error("Expected workspace URI array");
            cwd = normalizeLocalPathIdentity(uris.find(uri => typeof uri === "string"));
          } catch { diagnostics.push({ code: "antigravity_invalid_summary_workspace", detail: `Conversation ${id} has malformed workspace URIs` }); }
        }
        const title = text(row.title);
        const updatedAt = text(row.last_modified_time);
        const nativeParent = text(row.parent_conversation_id);
        const parent = nativeParent ? antigravityNativeId(filePath, nativeParent) : undefined;
        const nestingDepth = typeof row.nesting_depth === "number" ? row.nesting_depth : 0;
        const agentName = text(row.agent_name);
        const executionRole: SessionExecutionRole | undefined =
          parent || nestingDepth > 0 ? "subagent" : agentName ? "custom_agent" : undefined;
        return [{
          sessionId,
          title,
          updatedAt,
          workingDirectory: cwd,
          ...(executionRole ? { executionRole } : {}),
          ...(agentName ? { agentName } : {}),
          diagnostics,
          records: [{ pointer: `sqlite:conversation_summaries[${id}]`, observedAt: updatedAt,
            rawJson: JSON.stringify({
              id: sessionId,
              title,
              cwd,
              parentId: parent,
              isSidechain: parent ? true : undefined,
              ...(agentName ? { agentId: agentName } : {}),
              antigravitySqlite: { workspaceUris: row.workspace_uris },
            }) }],
        }];
      });
  } finally { db.close(); }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}
function text(value: unknown): string | undefined { return typeof value === "string" && value ? value : undefined; }
function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value === null || value === undefined) return new Uint8Array();
  throw new Error("Expected protobuf BLOB");
}
function base64(value: unknown): string | undefined { return value instanceof Uint8Array ? Buffer.from(value).toString("base64") : text(value); }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object"; }
function parseArguments(value: string | undefined): unknown {
  try { return value ? JSON.parse(value) : {}; } catch { return { raw: value }; }
}
