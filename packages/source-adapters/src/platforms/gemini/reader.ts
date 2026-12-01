// Replay Gemini's native chat files and translate message fields at the parse
// boundary. Canonical linking, ordering and usage aggregation stay downstream.
import { forEachNonEmptyTrimmedLine } from "../../core/jsonl-records.js";
import { asNumber, asString, isObject } from "../../core/type-guards.js";
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";

type Row = Record<string, unknown>;
type Diagnostics = NonNullable<ExtractedSessionSeed["diagnostics"]>;

export function readGeminiConversation(filePath: string, buffer: Buffer): {
  conversation: Row;
  diagnostics: Diagnostics;
  opaqueRecords: ExtractedSessionSeed["records"];
} {
  const diagnostics: Diagnostics = [];
  const opaqueRecords = new Map<string, ExtractedSessionSeed["records"][number]>();
  let currentRecord: { pointer: string; text: string } | undefined;
  const loss = (code: string, detail: string) => {
    diagnostics.push({ code: `gemini_${code}`, detail });
    if (currentRecord && !opaqueRecords.has(currentRecord.pointer)) {
      opaqueRecords.set(currentRecord.pointer, { pointer: currentRecord.pointer,
        rawJson: JSON.stringify({ role: "system", content: [], geminiOpaqueRecord: currentRecord.text }) });
    }
  };
  let metadata: Row = {};
  let messages = new Map<string, Row>();
  const upsert = (value: unknown, location: string) => {
    if (isObject(value) && asString(value.id)) messages.set(value.id, value);
    else loss("invalid_message", `${location}: message has no native identity`);
  };
  const patchMessage = (value: unknown) => {
    if (!isObject(value) || !asString(value.id)) {
      loss("invalid_patch", "Message patch has no native identity");
      return;
    }
    const target = messages.get(value.id);
    if (!target) return; // The producer ignores patches for removed messages.
    if ("content" in value) target.content = value.content;
    if (Array.isArray(value.toolCalls) && Array.isArray(target.toolCalls)) {
      for (const patch of value.toolCalls) {
        if (!isObject(patch)) continue;
        const tool = target.toolCalls.find(item => isObject(item) && item.id === patch.id);
        if (isObject(tool)) {
          if ("result" in patch) tool.result = patch.result;
          if ("status" in patch) tool.status = patch.status;
        }
      }
    }
  };
  const text = buffer.toString("utf8");
  if (!filePath.endsWith(".jsonl")) {
    currentRecord = { pointer: "native:json", text };
    try {
      const value: unknown = JSON.parse(text);
      if (!isObject(value)) throw new Error("Expected a session object");
      metadata = value;
      if (Array.isArray(value.messages)) {
        // Legacy sessions without message IDs retain their positional evidence.
        value.messages.forEach((msg, index) => {
          if (isObject(msg)) messages.set(asString(msg.id) ?? `legacy:${index}`, msg);
          else loss("invalid_message", `messages[${index}] is not an object`);
        });
      } else loss("invalid_session", "Session has no messages array");
    } catch {
      loss("invalid_json", "Session is not a valid JSON object");
    }
  } else {
    forEachNonEmptyTrimmedLine(text, (line, ordinal) => {
      currentRecord = { pointer: `native:record[${ordinal}]`, text: line };
      const location = `Record ${ordinal + 1}`;
      let row: unknown;
      try { row = JSON.parse(line); }
      catch { loss("invalid_jsonl", `${location}: malformed JSON`); return; }
      if (!isObject(row)) { loss("invalid_record", `${location}: expected an object`); return; }
      if (typeof row.$rewindTo === "string") {
        // Rewind removes the named message and everything after it. An unknown
        // target clears the log, matching the producer's replay semantics.
        let remove = false;
        if (!messages.has(row.$rewindTo)) messages.clear();
        else for (const id of messages.keys()) {
          if (id === row.$rewindTo) remove = true;
          if (remove) messages.delete(id);
        }
      } else if (isObject(row.$patch)) {
        const patch = row.$patch;
        if ("id" in patch) patchMessage(patch);
        if (Array.isArray(patch.updates)) patch.updates.forEach(patchMessage);
        if (Array.isArray(patch.removeIds)) {
          for (const id of patch.removeIds) if (typeof id === "string") messages.delete(id);
        }
        if (Array.isArray(patch.orderIds)) {
          const ordered = new Map<string, Row>();
          for (const id of patch.orderIds) {
            if (typeof id === "string" && messages.has(id)) ordered.set(id, messages.get(id)!);
          }
          for (const id of ordered.keys()) messages.delete(id);
          messages = new Map([...messages, ...ordered]);
        }
        if (!Object.keys(patch).some(key => ["id", "updates", "removeIds", "orderIds"].includes(key))) {
          loss("unknown_patch", `${location}: unsupported message patch`);
        }
      } else if (asString(row.sessionId) && !asString(row.type)) {
        metadata = { ...metadata, ...row };
        if (Array.isArray(row.messages)) row.messages.forEach(value => upsert(value, location));
      } else if (asString(row.id)) {
        upsert(row, location);
      } else if (isObject(row.$set)) {
        if ("messages" in row.$set) {
          if (Array.isArray(row.$set.messages)) {
            messages.clear();
            row.$set.messages.forEach(value => upsert(value, location));
          } else loss("invalid_checkpoint", `${location}: checkpoint messages is not an array`);
        }
        metadata = { ...metadata, ...row.$set };
      } else {
        loss("unknown_record", `${location}: unsupported session log record`);
      }
    });
  }
  currentRecord = undefined;
  if (!asString(metadata.sessionId) && !asString(metadata.id)) {
    loss("missing_session_id", "Session metadata has no native session identity");
  }
  const onInvalidTokens = (detail: string) => {
    diagnostics.push({ code: "gemini_invalid_token_usage", detail });
  };
  return {
    conversation: {
      ...metadata,
      messages: [...messages.values()].map(message => normalizeMessage(message, onInvalidTokens)),
    },
    diagnostics,
    opaqueRecords: [...opaqueRecords.values()],
  };
}

function isEmptyTextPart(entry: unknown): boolean {
  if (!isObject(entry) || typeof entry.text !== "string" || entry.text.trim().length > 0) {
    return false;
  }
  return Object.keys(entry).every((key) => key === "text" || key === "type");
}

function normalizeMessage(message: Row, onInvalidTokens: (detail: string) => void): Row {
  const type = asString(message.type);
  const role = type === "gemini" ? "assistant"
    : type === "user" ? "user"
    : ["info", "error", "warning"].includes(type ?? "") ? "system" : message.role;
  const rawContent: unknown[] = Array.isArray(message.content) ? [...message.content]
    : message.content === undefined ? [] : [message.content];
  const content: unknown[] = rawContent.filter((entry) => !isEmptyTextPart(entry));
  if (Array.isArray(message.toolCalls)) {
    for (const call of message.toolCalls) {
      if (!isObject(call)) continue;
      content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
      if (call.result !== undefined && call.result !== null) {
        content.push({ type: "tool_result", tool_use_id: call.id, content: call.result,
          is_error: call.status === "error" });
      }
    }
  }
  const tokens = isObject(message.tokens) ? message.tokens : undefined;
  const input = asNumber(tokens?.input);
  const cached = asNumber(tokens?.cached);
  const tool = asNumber(tokens?.tool);
  const output = asNumber(tokens?.output);
  const thoughts = asNumber(tokens?.thoughts);
  let nonCachedInput: number | undefined;
  if (input !== undefined) {
    const rawNonCached = input - (cached ?? 0);
    if (rawNonCached < 0) {
      onInvalidTokens(
        `Message ${asString(message.id) ?? "<unknown>"}: cached tokens (${cached}) exceed input tokens (${input})`,
      );
      nonCachedInput = 0;
    } else {
      nonCachedInput = rawNonCached;
    }
  }
  let toolTokens = tool;
  if (toolTokens !== undefined && toolTokens < 0) {
    onInvalidTokens(
      `Message ${asString(message.id) ?? "<unknown>"}: negative tool token count (${toolTokens}) clamped to 0`,
    );
    toolTokens = 0;
  }
  const inputTokens =
    nonCachedInput === undefined && toolTokens === undefined
      ? undefined
      : (nonCachedInput ?? 0) + (toolTokens ?? 0);
  return {
    ...message, role, content,
    // Gemini input includes cached tokens; tool prompt tokens (toolUsePromptTokenCount)
    // are billed as prompt input and included in tokens.total; output excludes thoughts.
    // Translate once to option B's noncached input and inclusive output.
    ...(tokens ? { tokens: undefined, usage: {
      input_tokens: inputTokens,
      cache_read_input_tokens: cached,
      output_tokens: output === undefined && thoughts === undefined ? undefined : (output ?? 0) + (thoughts ?? 0),
      reasoning_output_tokens: thoughts,
      total_tokens: asNumber(tokens.total),
    } } : {}),
  };
}
