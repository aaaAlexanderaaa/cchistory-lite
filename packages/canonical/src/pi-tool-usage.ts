/** Account for Pi tool-result summaries alongside the child transcripts that report the detailed calls. */
import path from "node:path";
import { extractTokenUsageFromPayload, mergeTokenUsageMetrics, diffTokenUsageMetrics, type ParsedSessionEvidence,
  type TokenUsageMetrics, type ConversationAtom } from "@cchistory/domain";

export function resolvePiToolResultUsage(evidence: ParsedSessionEvidence): readonly ConversationAtom[] {
  const files = evidence.piSessionAtomsByFile;
  if (!files?.size || !evidence.atoms.some(atom => Array.isArray(atom.payload.child_session_files))) return evidence.atoms;
  const findChild = (file: string) => {
    if (files.has(file)) return files.get(file);
    // Copied native trees can retain their original absolute paths. Only
    // relocate descendants of this parent's own uniquely named artifact dir.
    for (const blob of evidence.blobs) {
      const parent = path.basename(blob.origin_path, ".jsonl");
      const native = file.replaceAll("\\", "/");
      const marker = `/${parent}/`;
      const offset = native.lastIndexOf(marker);
      if (offset < 0) continue;
      const parts = native.slice(offset + marker.length).split("/");
      if (parts.includes("..")) continue;
      const child = files.get(path.join(path.dirname(blob.origin_path), parent, ...parts));
      if (child) return child;
    }
    return undefined;
  };
  return evidence.atoms.flatMap(atom => {
    const refs = atom.payload.child_session_files;
    const usage = Array.isArray(refs) ? extractTokenUsageFromPayload(atom.payload) : undefined;
    if (!usage || !Array.isArray(refs)) return [atom];
    let covered: TokenUsageMetrics | undefined;
    const seen = new Set<string>();
    for (const ref of new Set(refs)) {
      if (typeof ref !== "string") continue;
      for (const child of findChild(ref) ?? []) {
        const id = child.payload.independent_usage_event_id;
        if (typeof id !== "string" || seen.has(id) || child.session_ref === atom.session_ref) continue;
        seen.add(id);
        covered = mergeTokenUsageMetrics(covered, extractTokenUsageFromPayload(child.payload));
      }
    }
    if (!covered?.total_tokens) return [atom];
    const remainder = diffTokenUsageMetrics(usage, covered);
    if (!remainder.total_tokens) return [];
    if (usage.reported_cost_usd !== undefined && covered.reported_cost_usd !== undefined) {
      remainder.reported_cost_usd = Math.max(0, usage.reported_cost_usd - covered.reported_cost_usd);
    }
    return [{ ...atom, payload: { ...atom.payload, token_usage: remainder } }];
  });
}
