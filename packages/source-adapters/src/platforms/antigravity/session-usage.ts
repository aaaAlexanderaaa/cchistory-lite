// Reconcile Antigravity database, transcript, and delegated copies before projection.
import type { SessionBuildInput } from "../../core/types.js";
import { antigravityTranscriptId, isAntigravityConversationDatabase } from "../antigravity.js";

export function reconcileAntigravitySessionUsage(sessions: SessionBuildInput[]): void {
  const seen = new Set<string>();
  // The subagent owns the vendor response that the parent also logs.
  sessions.sort((a, b) => Number(b.draft.execution_role === "subagent") - Number(a.draft.execution_role === "subagent") ||
    a.draft.id.localeCompare(b.draft.id));
  for (const session of sessions) {
    reconcileAntigravityTranscriptUsage(session);
    const duplicateFragments = new Set<string>();
    for (const fragment of session.fragments) {
      const responseKey = fragment.payload.antigravity_response_key;
      if (typeof responseKey !== "string") continue;
      if (seen.has(responseKey)) duplicateFragments.add(fragment.id);
      else seen.add(responseKey);
    }
    dropUsageFragments(session, duplicateFragments);
  }
}

function dropUsageFragments(session: SessionBuildInput, ids: Set<string>): void {
  if (!ids.size) return;
  session.fragments = session.fragments.filter(fragment => !ids.has(fragment.id));
  const droppedAtoms = new Set(session.atoms.filter(atom => atom.fragment_refs.some(id => ids.has(id))).map(atom => atom.id));
  session.atoms = session.atoms.filter(atom => !droppedAtoms.has(atom.id));
  session.edges = session.edges.filter(edge => !droppedAtoms.has(edge.from_atom_id) && !droppedAtoms.has(edge.to_atom_id));
}

// A transcript and its conversation DB can overlap partially. Merge only
// equal native step indices, after duplicate SQLite copies have been resolved.
function reconcileAntigravityTranscriptUsage(session: SessionBuildInput): void {
  if (!session.blobs.some(blob => antigravityTranscriptId(blob.origin_path))) return;
  const dbBlobs = new Set(session.blobs.filter(blob => isAntigravityConversationDatabase(blob.origin_path)).map(blob => blob.id));
  const dbRecords = new Set(session.records.filter(record => dbBlobs.has(record.blob_id)).map(record => record.id));
  const transcriptRecords = new Set(session.records.filter(record => record.record_path_or_offset.startsWith("transcript:steps[")).map(record => record.id));
  const covered = new Set<number>();
  const models = new Map<number, string>();
  for (const fragment of session.fragments) {
    if (!dbRecords.has(fragment.record_id)) continue;
    if (Array.isArray(fragment.payload.covered_step_indices)) {
      for (const index of fragment.payload.covered_step_indices) if (typeof index === "number") covered.add(index);
    }
    const entries = fragment.payload.antigravity_step_models;
    if (entries && typeof entries === "object") {
      for (const [step, model] of Object.entries(entries)) if (typeof model === "string") models.set(Number(step), model);
    }
  }
  const duplicateFragments = new Set<string>();
  const modelsByFragment = new Map<string, string>();
  for (const fragment of session.fragments) {
    if (!transcriptRecords.has(fragment.record_id) || !Array.isArray(fragment.payload.covered_step_indices)) continue;
    const index = fragment.payload.covered_step_indices[0];
    if (covered.has(index)) duplicateFragments.add(fragment.id);
    else {
      covered.add(index);
      const model = models.get(index);
      if (model) {
        fragment.payload = { ...fragment.payload, model };
        modelsByFragment.set(fragment.id, model);
      }
    }
  }
  dropUsageFragments(session, duplicateFragments);
  for (const atom of session.atoms) {
    const model = atom.fragment_refs.map(id => modelsByFragment.get(id)).find(Boolean);
    if (model) atom.payload = { ...atom.payload, model };
  }
}
