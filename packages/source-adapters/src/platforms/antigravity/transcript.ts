// Read agy's per-step billing evidence from its native transcript.
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";
import { forEachNonEmptyTrimmedLine } from "../../core/jsonl-records.js";
import { antigravityNativeId } from "./profiles.js";
import { antigravityTranscriptId } from "../antigravity.js";

export function extractAntigravityTranscriptSeeds(filePath: string, content: Buffer): ExtractedSessionSeed[] {
  const id = antigravityTranscriptId(filePath);
  if (!id) return [];
  const steps = new Map<number, ExtractedSessionSeed["records"][number]>();
  const diagnostics: NonNullable<ExtractedSessionSeed["diagnostics"]> = [];
  forEachNonEmptyTrimmedLine(content.toString("utf8"), (line, ordinal) => {
    let row;
    try { row = JSON.parse(line); }
    catch {
      diagnostics.push({ code: "antigravity_invalid_transcript_step", detail: `Invalid JSON at transcript line ${ordinal + 1}` });
      return;
    }
    if (row?.source !== "MODEL" || !Number.isSafeInteger(row.step_index) || row.step_index < 0 ||
        row.input_tokens == null && row.output_tokens == null) return;
    if (typeof row.created_at !== "string" || !Number.isFinite(Date.parse(row.created_at)) ||
        ![row.input_tokens, row.output_tokens, row.cache_read_tokens ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)) {
      diagnostics.push({ code: "antigravity_invalid_transcript_usage", detail: `Invalid usage at transcript line ${ordinal + 1}` });
      return;
    }
    const observedAt = new Date(row.created_at).toISOString();
    steps.set(row.step_index, { pointer: `transcript:steps[${row.step_index}]:usage`, observedAt,
      rawJson: JSON.stringify({ timestamp: observedAt, usage_only: true, covered_step_indices: [row.step_index],
        model: typeof row.model === "string" ? row.model : undefined,
        usage: { input_tokens: row.input_tokens, cache_read_input_tokens: row.cache_read_tokens, output_tokens: row.output_tokens } }) });
  });
  if (!steps.size && !diagnostics.length) return [];
  const records = [...steps.values()];
  const times = records.map(record => record.observedAt!).sort();
  return [{ sessionId: `sess:antigravity:${antigravityNativeId(filePath, id)}`, createdAt: times[0], updatedAt: times.at(-1), records, diagnostics }];
}
