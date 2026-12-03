/** Combines records from partially migrated ZCode tables using native message IDs. */
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";
import { encodeRecordValue } from "../../core/decoded-record.js";
import { asString } from "../../core/type-guards.js";

export function mergeZcodeStoreGenerations(
  legacy: ExtractedSessionSeed, current: ExtractedSessionSeed, retainRaw: boolean,
): ExtractedSessionSeed {
  const records = [...current.records];
  const conversations = new Map<string, number>();
  const billed = new Set<string>();
  for (const [i, record] of records.entries()) {
    const value = record.parsedValue ?? JSON.parse(record.rawJson);
    const id = asString(value.id);
    if (!id) continue;
    if (value.usage_only) billed.add(id);
    else if (value.role) conversations.set(id, i);
  }

  for (const record of legacy.records) {
    if (!record.pointer.startsWith("message:")) {
      records.push(record);
      continue;
    }
    const id = record.pointer.slice("message:".length);
    const index = conversations.get(id);
    if (index === undefined && !billed.has(id)) {
      records.push(record);
      continue;
    }
    const older = record.parsedValue ?? JSON.parse(record.rawJson);
    const newer = index === undefined ? {} : records[index]!.parsedValue ?? JSON.parse(records[index]!.rawJson);
    const merged = { ...older, ...newer, content: newer.content?.length ? newer.content : older.content };
    if (billed.has(id)) delete merged.usage;
    const metadata = index === undefined ? record : records[index]!;
    const normalized = { pointer: metadata.pointer, observedAt: metadata.observedAt, ...encodeRecordValue(merged, retainRaw) };
    if (index === undefined) records.push(normalized);
    else records[index] = normalized;
  }
  records.sort((a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? ""));
  return { ...legacy, ...current, records, diagnostics: [...legacy.diagnostics ?? [], ...current.diagnostics ?? []] };
}
