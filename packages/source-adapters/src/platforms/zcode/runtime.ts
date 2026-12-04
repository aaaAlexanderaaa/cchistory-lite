import { readBudgetedSqliteRows, SQLITE_ROW_OVERHEAD_BYTES, type SourceReadBudget } from "../../core/read-budget.js";
import { encodeRecordValue as encodeRecord } from "../../core/decoded-record.js";
import { zcodeModel, normalizeZcodeTokenUsage } from "./usage.js";
import { mergeZcodeStoreGenerations } from "./migration.js";
import { openCodeSessionReaders } from "../opencode/sqlite.js";
import { DatabaseSync } from "node:sqlite";
import { maxIso } from "@cchistory/domain";
import type { SourcePlatform } from "@cchistory/domain";
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";

interface TokenUsageLike {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
  reported_cost_usd?: number;
  model?: string;
}

interface ZcodeRuntimeHelpers {
  asString(value: unknown): string | undefined;
  asNumber(value: unknown): number | undefined;
  isObject(value: unknown): value is Record<string, any>;
  safeJsonParse(value: string | undefined): unknown;
  epochMillisToIso(value: number | undefined): string | undefined;
  nowIso(): string;
  normalizeWorkspacePath(value: string): string | undefined;
}

interface ZcodeSessionRow {
  id: unknown;
  parent_id: unknown;
  directory: unknown;
  path: unknown;
  title: unknown;
  task_type: unknown;
  time_created: unknown;
  time_updated: unknown;
  time_archived: unknown;
  trace_id: unknown;
}

interface ZcodeMessageRow {
  id: unknown;
  session_id: unknown;
  time_created: unknown;
  time_updated: unknown;
  data: unknown;
}

interface ZcodePartRow {
  id: unknown;
  message_id: unknown;
  session_id: unknown;
  time_created: unknown;
  time_updated: unknown;
  data: unknown;
}

interface ZcodeSessionTaskLinkRow {
  parent_session_id: unknown;
  child_session_id: unknown;
  role: unknown;
  label: unknown;
  agent_type: unknown;
  model: unknown;
  status: unknown;
  time_created: unknown;
}

export function extractZcodeSqliteSeeds(
  platform: SourcePlatform,
  filePath: string,
  helpers: ZcodeRuntimeHelpers,
  targetSessionRefs: readonly string[] = [],
  budget?: SourceReadBudget,
): ExtractedSessionSeed[] | undefined {
  const seeds = [...iterateZcodeSqliteSeeds(platform, filePath, helpers, targetSessionRefs, budget)];
  return seeds.length ? seeds : undefined;
}

/** Keep the native transaction open while consuming one logical session at a time. */
export function* iterateZcodeSqliteSeeds(
  platform: SourcePlatform, filePath: string, helpers: ZcodeRuntimeHelpers,
  targetSessionRefs: readonly string[] = [], budget?: SourceReadBudget,
  retainRawRecords = true,
): Generator<ExtractedSessionSeed> {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec("BEGIN");
    const hasLegacyTables = tableExists(db, "session") && tableExists(db, "message") && tableExists(db, "part");
    const hasV2Tables = tableExists(db, "session_message") && tableExists(db, "session_part");
    const checkLegacyMessage = hasLegacyTables ? db.prepare("SELECT 1 FROM message WHERE id = ? LIMIT 1") : undefined;
    const checkV2Message = hasV2Tables ? db.prepare("SELECT 1 FROM session_message WHERE id = ? LIMIT 1") : undefined;
    const originalMessageExists = (messageId: string) =>
      Boolean(checkLegacyMessage?.get(messageId) || checkV2Message?.get(messageId));
    const v2Sessions = hasV2Tables
      ? openCodeSessionReaders(db, filePath, { platform: "zcode", targetSessionRefs, budget, originalMessageExists })
      : new Map<string, () => ExtractedSessionSeed | undefined>();
    if (!hasLegacyTables) {
      for (const read of v2Sessions.values()) {
        const seed = read();
        if (seed) yield seed;
      }
      return;
    }

    const targetIds = targetSessionRefs.map((ref) => ref.replace(/^sess:zcode:/u, ""));
    const placeholders = targetIds.map(() => "?").join(", ");
    const columns = new Set(db.prepare("PRAGMA table_info(session)").all().map(row => row.name));
    const sessionColumns = ["id", "parent_id", "directory", "path", "title", "task_type", "time_created", "time_updated", "time_archived", "trace_id"]
      .filter(column => columns.has(column));
    const sessionRows = readBudgetedSqliteRows(db, `
      SELECT ${sessionColumns.join(", ")}
      FROM session
      ${targetIds.length > 0 ? `WHERE id IN (${placeholders})` : ""}
      ORDER BY time_created, id
    `, sessionColumns, targetIds, budget, `${filePath}:session`) as unknown as ZcodeSessionRow[];
    let locator = "rowid";
    try { db.prepare("SELECT rowid FROM part LIMIT 0"); } catch { locator = "id"; }
    const partColumns = ["id", "message_id", "session_id", "time_created", "time_updated", "data"];
    const lengths = partColumns.map(column => `coalesce(length(CAST("${column}" AS BLOB)), 0)`).join(" + ");
    const partWhere = targetIds.length ? `WHERE session_id IN (${placeholders})` : "";
    // Price only the retained locator inventory. Its numeric size field needs at
    // most 24 bytes; estimating it must not evaluate every large body or sort again.
    const inventoryRowOverheadBytes = SQLITE_ROW_OVERHEAD_BYTES + 24;
    const inventoryAdmission = `SELECT coalesce(sum(${inventoryRowOverheadBytes} + coalesce(length(CAST(${locator} AS BLOB)), 0)
      + coalesce(length(CAST(message_id AS BLOB)), 0)), 0) AS bytes FROM part ${partWhere}`;
    const partInventory = readBudgetedSqliteRows(db, `SELECT ${locator} AS native_locator, message_id, ${SQLITE_ROW_OVERHEAD_BYTES} + ${lengths} AS native_bytes
      FROM part ${partWhere}
      ORDER BY session_id, time_created, id`, ["native_locator", "message_id", "native_bytes"], targetIds, budget,
    `${filePath}:part inventory`, inventoryAdmission);
    const partsByMessageId = groupRows(partInventory, row => helpers.asString(row.message_id));
    const readPart = db.prepare(`SELECT ${partColumns.join(", ")} FROM part WHERE ${locator} = ?`);
    const taskLinkRows = tableExists(db, "session_task_link")
      ? readBudgetedSqliteRows(db, `
          SELECT parent_session_id, child_session_id, role, label, agent_type, model, status, time_created
          FROM session_task_link
          ${targetIds.length > 0
            ? `WHERE parent_session_id IN (${placeholders}) OR child_session_id IN (${placeholders})`
            : ""}
          ORDER BY time_created, child_session_id
        `, ["parent_session_id", "child_session_id", "role", "label", "agent_type", "model", "status", "time_created"], [...targetIds, ...targetIds], budget, `${filePath}:session_task_link`) as unknown as ZcodeSessionTaskLinkRow[]
      : [];

    const relationByChildSessionId = new Map(
      taskLinkRows
        .map((row) => [helpers.asString(row.child_session_id), row] as const)
        .filter((entry): entry is readonly [string, ZcodeSessionTaskLinkRow] => Boolean(entry[0])),
    );
    const relationsByParentSessionId = groupRows(
      taskLinkRows,
      (row) => helpers.asString(row.parent_session_id),
    );
    const targetIdSet = new Set(targetIds);

    for (const session of sessionRows) {
      const id = helpers.asString(session.id);
      if (!id) continue;
      const messages = readBudgetedSqliteRows(db, `SELECT id, session_id, time_created, time_updated, data
        FROM message WHERE session_id = ? ORDER BY time_created, id`,
      ["id", "session_id", "time_created", "time_updated", "data"], [id], budget, `${filePath}:message:${id}`) as unknown as ZcodeMessageRow[];
      const seed = buildZcodeSessionSeed(
          platform,
          session,
          messages,
          messageId => (partsByMessageId.get(messageId) ?? []).map(entry => {
            budget?.admit(Number(entry.native_bytes), `${filePath}:part:${messageId}`);
            return readPart.get(entry.native_locator!) as unknown as ZcodePartRow;
          }),
          originalMessageExists,
          relationByChildSessionId,
          relationsByParentSessionId,
          targetIdSet,
          helpers,
          retainRawRecords,
        );
      if (seed) {
        const current = v2Sessions.get(id)?.();
        yield current ? mergeZcodeStoreGenerations(seed, current, retainRawRecords) : seed;
        v2Sessions.delete(id);
      }
    }
    for (const read of v2Sessions.values()) {
      const seed = read();
      if (seed) yield seed;
    }
  } finally {
    db.close();
  }
}

function buildZcodeSessionSeed(
  platform: SourcePlatform,
  session: ZcodeSessionRow,
  messages: readonly ZcodeMessageRow[],
  readParts: (messageId: string) => ZcodePartRow[],
  originalMessageExists: (id: string) => boolean,
  relationByChildSessionId: Map<string, ZcodeSessionTaskLinkRow>,
  relationsByParentSessionId: Map<string, ZcodeSessionTaskLinkRow[]>,
  targetIds: ReadonlySet<string>,
  helpers: ZcodeRuntimeHelpers,
  retainRawRecords: boolean,
): ExtractedSessionSeed | undefined {
  const sourceSessionId = helpers.asString(session.id);
  if (!sourceSessionId) {
    return undefined;
  }

  const sessionId = `sess:${platform}:${sourceSessionId}`;
  const title = helpers.asString(session.title);
  const workingDirectory =
    normalizeZcodePath(helpers.asString(session.directory), helpers) ??
    normalizeZcodePath(helpers.asString(session.path), helpers);
  const createdAt = epochMillisToIso(session.time_created, helpers);
  const updatedAt = epochMillisToIso(session.time_updated, helpers) ?? createdAt;
  const relation = relationByChildSessionId.get(sourceSessionId);
  const model = helpers.asString(relation?.model);
  const parentUuid = helpers.asString(session.parent_id) ?? helpers.asString(relation?.parent_session_id);
  const agentId = helpers.asString(relation?.agent_type) ?? helpers.asString(relation?.role);
  const records: ExtractedSessionSeed["records"] = [
    {
      pointer: "meta",
      observedAt: createdAt ?? helpers.nowIso(),
      ...encodeRecord({
        id: sessionId,
        title,
        cwd: workingDirectory,
        model,
        parentId: parentUuid,
        agentId,
        isSidechain: Boolean(parentUuid),
        zcode: {
          source_session_id: sourceSessionId,
          task_type: helpers.asString(session.task_type),
          trace_id: helpers.asString(session.trace_id),
          relation_label: helpers.asString(relation?.label),
          relation_status: helpers.asString(relation?.status),
          archived_at: epochMillisToIso(session.time_archived, helpers),
        },
      }, retainRawRecords),
    },
  ];

  if (targetIds.has(sourceSessionId)) {
    for (const [index, outboundRelation] of (relationsByParentSessionId.get(sourceSessionId) ?? []).entries()) {
      const childSessionId = helpers.asString(outboundRelation.child_session_id);
      if (!childSessionId) continue;
      const observedAt = epochMillisToIso(outboundRelation.time_created, helpers) ?? updatedAt ?? helpers.nowIso();
      records.push({
        pointer: `relation:outbound:${childSessionId}:${index}`,
        observedAt,
        ...encodeRecord({
          parentId: sessionId,
          childSessionId: `sess:${platform}:${childSessionId}`,
          isSidechain: true,
          agentId: helpers.asString(outboundRelation.agent_type) ?? helpers.asString(outboundRelation.role),
        }, retainRawRecords),
      });
    }
  }

  let latestActivityAt = updatedAt;
  for (const message of messages) {
    const messageParts = readParts(helpers.asString(message.id) ?? "");
    const messageRecord = buildZcodeMessageRecord(message, messageParts, workingDirectory, helpers, retainRawRecords, originalMessageExists);
    if (!messageRecord) {
      continue;
    }
    latestActivityAt = maxIso(latestActivityAt, messageRecord.observedAt);
    latestActivityAt = maxIso(latestActivityAt, latestZcodeRowTimestamp(message, helpers));
    for (const part of messageParts) {
      latestActivityAt = maxIso(latestActivityAt, latestZcodeRowTimestamp(part, helpers));
    }
    records.push(messageRecord);
  }

  if (records.length <= 1) {
    return undefined;
  }

  return {
    sessionId,
    title,
    createdAt,
    updatedAt: latestActivityAt ?? records.at(-1)?.observedAt ?? updatedAt,
    model,
    workingDirectory,
    records,
  };
}

function buildZcodeMessageRecord(
  message: ZcodeMessageRow,
  parts: ZcodePartRow[],
  defaultWorkingDirectory: string | undefined,
  helpers: ZcodeRuntimeHelpers,
  retainRawRecords: boolean,
  originalMessageExists: (id: string) => boolean,
): ExtractedSessionSeed["records"][number] | undefined {
  const messageId = helpers.asString(message.id);
  const parsedMessage = parseJsonObject(helpers.asString(message.data), helpers);
  const role = helpers.asString(parsedMessage.role);
  const content: Record<string, unknown>[] = [];
  const messageLevelUsage = normalizeZcodeTokenUsage(parsedMessage.tokens, parsedMessage);
  const hasMessageLevelTokens = hasZcodeTokenCounter(messageLevelUsage);
  let stepUsage: TokenUsageLike | undefined;
  let stepCostSum = 0;
  let allStepPartsHadCost = true;
  let stepPartCount = 0;
  let stopReason = helpers.asString(parsedMessage.finish);

  for (const part of parts) {
    const parsedPart = parseJsonObject(helpers.asString(part.data), helpers);
    const partType = helpers.asString(parsedPart.type)?.trim();
    if (partType === "text") {
      const text = helpers.asString(parsedPart.text);
      if (text?.trim()) {
        content.push(
          parsedPart.synthetic === true
            ? { type: "text", text, synthetic: true }
            : { type: "text", text },
        );
      }
      continue;
    }
    if (partType === "file") {
      const text = helpers.asString(parsedPart.text) ?? helpers.asString(parsedPart.name) ?? helpers.asString(parsedPart.path);
      if (text?.trim()) {
        content.push({ type: "text", text });
      }
      continue;
    }
    if (partType === "tool") {
      const toolContent = normalizeZcodeToolPart(parsedPart, helpers);
      content.push(...toolContent);
      continue;
    }
    if (partType === "step-finish") {
      if (!hasMessageLevelTokens) {
        const partUsage = normalizeZcodeTokenUsage(
          parsedPart.tokens,
          { ...parsedMessage, cost: undefined },
          parsedPart.cost,
        );
        if (partUsage) {
          stepPartCount += 1;
          const partCost = helpers.asNumber(parsedPart.cost);
          if (partCost !== undefined && partCost >= 0) {
            stepCostSum += partCost;
          } else {
            allStepPartsHadCost = false;
          }
          stepUsage = stepUsage ? mergeZcodeStepUsage(stepUsage, partUsage) : partUsage;
        }
      }
      stopReason = helpers.asString(parsedPart.reason) ?? stopReason;
    }
  }

  if (stepUsage) {
    if (stepPartCount > 0 && allStepPartsHadCost && stepCostSum > 0) {
      stepUsage = { ...stepUsage, reported_cost_usd: stepCostSum };
    } else {
      const { reported_cost_usd: _ignored, ...rest } = stepUsage;
      stepUsage = rest;
    }
  }
  let usage: TokenUsageLike | undefined = hasMessageLevelTokens ? messageLevelUsage : stepUsage;
  if (!hasMessageLevelTokens && messageLevelUsage?.reported_cost_usd !== undefined) {
    if (!usage) {
      usage = messageLevelUsage;
    } else if (usage.reported_cost_usd === undefined) {
      usage = { ...usage, reported_cost_usd: messageLevelUsage.reported_cost_usd };
    }
  }

  if (!role && content.length === 0 && !usage) {
    return undefined;
  }

  const observedAt =
    epochMillisToIso(message.time_created, helpers) ??
    epochMillisToIso(parsedMessage.time && helpers.isObject(parsedMessage.time) ? parsedMessage.time.created : undefined, helpers) ??
    helpers.nowIso();
  const pathInfo = helpers.isObject(parsedMessage.path) ? parsedMessage.path : undefined;
  const contextSnapshot = helpers.isObject(parsedMessage.contextSnapshot) ? parsedMessage.contextSnapshot : undefined;
  const envInfo = helpers.isObject(contextSnapshot?.envInfo) ? contextSnapshot.envInfo : undefined;
  const cwd =
    normalizeZcodePath(helpers.asString(pathInfo?.cwd), helpers) ??
    normalizeZcodePath(helpers.asString(envInfo?.cwd), helpers) ??
    defaultWorkingDirectory;
  const model = zcodeModel(parsedMessage);
  const metadata = helpers.isObject(parsedMessage.metadata) ? parsedMessage.metadata : undefined;
  const forkOrigin = helpers.isObject(metadata?.forkOrigin) ? metadata.forkOrigin : undefined;
  const original = helpers.asString(forkOrigin?.messageId) ?? helpers.asString(forkOrigin?.messageID);
  if (original && original !== messageId && originalMessageExists(original)) usage = undefined;


  return {
    pointer: `message:${messageId ?? observedAt}`,
    observedAt,
    ...encodeRecord({
      id: messageId,
      role: role ?? "assistant",
      timestamp: observedAt,
      updatedAt: epochMillisToIso(message.time_updated, helpers),
      content,
      usage,
      stopReason,
      model,
      cwd,
      zcode: {
        parent_message_id: helpers.asString(parsedMessage.parentID),
        provider_id: helpers.asString(parsedMessage.providerID) ??
          (helpers.isObject(parsedMessage.model) ? helpers.asString(parsedMessage.model.providerID) : undefined),
        mode: helpers.asString(parsedMessage.mode),
        agent: helpers.asString(parsedMessage.agent),
      },
    }, retainRawRecords),
  };
}

function normalizeZcodeToolPart(
  parsedPart: Record<string, unknown>,
  helpers: ZcodeRuntimeHelpers,
): Record<string, unknown>[] {
  const state = helpers.isObject(parsedPart.state) ? parsedPart.state : undefined;
  const callId = helpers.asString(parsedPart.callID) ?? helpers.asString(parsedPart.callId) ?? helpers.asString(parsedPart.id);
  const toolName = helpers.asString(parsedPart.tool) ?? helpers.asString(parsedPart.name) ?? "tool";
  const status = helpers.asString(state?.status);
  const entries: Record<string, unknown>[] = [
    {
      type: "tool_call",
      id: callId,
      name: toolName,
      input: state?.input ?? parsedPart.input ?? {},
    },
  ];
  const output = state?.output ?? parsedPart.output ?? state?.error ?? parsedPart.error;
  if (status || output !== undefined) {
    entries.push({
      type: "tool_result",
      tool_use_id: callId,
      content: output ?? { status },
    });
  }
  return entries;
}

function hasZcodeTokenCounter(usage: TokenUsageLike | undefined): boolean {
  if (!usage) return false;
  return (
    typeof usage.input_tokens === "number" ||
    typeof usage.output_tokens === "number" ||
    typeof usage.reasoning_output_tokens === "number" ||
    typeof usage.total_tokens === "number" ||
    typeof usage.cache_read_input_tokens === "number" ||
    typeof usage.cache_creation_input_tokens === "number"
  );
}

function mergeZcodeStepUsage(left: TokenUsageLike, right: TokenUsageLike): TokenUsageLike {
  const sum = (a: number | undefined, b: number | undefined) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const reportedCost =
    left.reported_cost_usd !== undefined && right.reported_cost_usd !== undefined
      ? left.reported_cost_usd + right.reported_cost_usd
      : undefined;
  return {
    input_tokens: sum(left.input_tokens, right.input_tokens),
    output_tokens: sum(left.output_tokens, right.output_tokens),
    reasoning_output_tokens: sum(left.reasoning_output_tokens, right.reasoning_output_tokens),
    total_tokens: sum(left.total_tokens, right.total_tokens),
    cache_read_input_tokens: sum(left.cache_read_input_tokens, right.cache_read_input_tokens),
    cache_creation_input_tokens: sum(left.cache_creation_input_tokens, right.cache_creation_input_tokens),
    model: right.model ?? left.model,
    ...(reportedCost !== undefined ? { reported_cost_usd: reportedCost } : {}),
  };
}

function parseJsonObject(rawJson: string | undefined, helpers: ZcodeRuntimeHelpers): Record<string, unknown> {
  const parsed = helpers.safeJsonParse(rawJson);
  return helpers.isObject(parsed) ? parsed : {};
}

function epochMillisToIso(value: unknown, helpers: ZcodeRuntimeHelpers): string | undefined {
  return helpers.epochMillisToIso(helpers.asNumber(value));
}

function latestZcodeRowTimestamp(
  row: { time_created: unknown; time_updated: unknown },
  helpers: ZcodeRuntimeHelpers,
): string | undefined {
  return maxIso(epochMillisToIso(row.time_created, helpers), epochMillisToIso(row.time_updated, helpers));
}

function normalizeZcodePath(value: string | undefined, helpers: ZcodeRuntimeHelpers): string | undefined {
  return value ? helpers.normalizeWorkspacePath(value) : undefined;
}

function groupRows<T>(rows: T[], getKey: (row: T) => string | undefined): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = getKey(row);
    if (!key) {
      continue;
    }
    const existing = grouped.get(key) ?? [];
    existing.push(row);
    grouped.set(key, existing);
  }
  return grouped;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?").get(tableName) as
    | { name?: unknown }
    | undefined;
  return typeof row?.name === "string";
}
