/**
 * Role: Reconcile Pi tool-result usage summaries against child transcript calls.
 * Owns no filesystem path resolution (child references are pre-resolved by source-adapters).
 */
import { extractTokenUsageFromPayload, mergeTokenUsageMetrics, diffTokenUsageMetrics, type ParsedSessionEvidence,
  type TokenUsageMetrics, type ConversationAtom } from "@cchistory/domain";

const RESIDUAL_COST_EPSILON = 1e-12;

interface NetUsageItem {
  id: string;
  sessionRef: string;
  usage: TokenUsageMetrics;
  /** Exact known USD cost (0 for zero-residual toolResult remainders); undefined if unrecorded. */
  costUsd: number | undefined;
}

export function resolvePiToolResultUsage(evidence: ParsedSessionEvidence): readonly ConversationAtom[] {
  const files = evidence.piSessionAtomsByFile;
  if (!files?.size || !evidence.atoms.some(atom => Array.isArray(atom.payload.child_session_files))) return evidence.atoms;

  const fileCache = new Map<string, NetUsageItem[]>();
  const visiting = new Set<string>();

  const reconcileAtoms = (
    atoms: readonly ConversationAtom[],
    seenInSession: Set<string>,
  ): { reconciledAtoms: ConversationAtom[]; netItems: NetUsageItem[] } => {
    const reconciledAtoms: ConversationAtom[] = [];
    const netItems: NetUsageItem[] = [];

    for (const atom of atoms) {
      const refs = atom.payload.child_session_files;
      const usage = Array.isArray(refs) ? extractTokenUsageFromPayload(atom.payload) : undefined;
      if (!usage || !Array.isArray(refs)) {
        reconciledAtoms.push(atom);
        const id = atom.payload.independent_usage_event_id;
        const leafUsage = extractTokenUsageFromPayload(atom.payload);
        if (typeof id === "string" && leafUsage) {
          netItems.push({ id, sessionRef: atom.session_ref, usage: leafUsage, costUsd: leafUsage.reported_cost_usd });
        }
        continue;
      }

      let covered: TokenUsageMetrics | undefined;
      let coveredCostSum = 0;
      let allCoveredHaveCost = true;
      let matchedAnyChild = false;

      for (const ref of new Set(refs)) {
        if (typeof ref !== "string") continue;
        for (const item of collectSubtreeNetItems(ref)) {
          if (item.sessionRef === atom.session_ref || seenInSession.has(item.id)) continue;
          seenInSession.add(item.id);
          matchedAnyChild = true;
          covered = mergeTokenUsageMetrics(covered, item.usage);
          if (item.costUsd !== undefined) {
            coveredCostSum += item.costUsd;
          } else {
            allCoveredHaveCost = false;
          }
          // Ancestors referencing this file also inherit all descendants already emitted in this subtree.
          netItems.push(item);
        }
      }

      if (!matchedAnyChild || !covered?.total_tokens) {
        reconciledAtoms.push(atom);
        const id = atom.payload.independent_usage_event_id;
        if (typeof id === "string") {
          netItems.push({ id, sessionRef: atom.session_ref, usage, costUsd: usage.reported_cost_usd });
        }
        continue;
      }

      const remainder = diffTokenUsageMetrics(usage, covered);
      let residualCost: number | undefined;
      if (usage.reported_cost_usd !== undefined && allCoveredHaveCost) {
        const diff = usage.reported_cost_usd - coveredCostSum;
        residualCost = diff > RESIDUAL_COST_EPSILON ? diff : 0;
        if (residualCost > 0) {
          remainder.reported_cost_usd = residualCost;
        }
      }
      if (!remainder.total_tokens && !(residualCost !== undefined && residualCost > 0)) {
        continue;
      }
      reconciledAtoms.push({
        ...atom,
        payload: { ...atom.payload, token_usage: remainder, token_count: remainder.total_tokens },
      });
      const id = atom.payload.independent_usage_event_id;
      if (typeof id === "string") {
        netItems.push({ id, sessionRef: atom.session_ref, usage: remainder, costUsd: residualCost });
      }
    }

    return { reconciledAtoms, netItems };
  };

  const collectSubtreeNetItems = (ref: string): NetUsageItem[] => {
    if (visiting.has(ref)) return [];
    const cached = fileCache.get(ref);
    if (cached) return cached;
    const childAtoms = files.get(ref);
    if (!childAtoms) return [];
    const enteredDepth = visiting.size;
    visiting.add(ref);
    try {
      const { netItems } = reconcileAtoms(childAtoms, new Set<string>());
      // Only memoize top-level cycle-free resolutions so a back-edge inside a cycle
      // never poisons the cache for another entry point.
      if (enteredDepth === 0) fileCache.set(ref, netItems);
      return netItems;
    } finally {
      visiting.delete(ref);
    }
  };

  // Share deducted child call IDs across all tool results in this session so duplicate
  // references to the same child transcript cannot be subtracted more than once.
  return reconcileAtoms(evidence.atoms, new Set<string>()).reconciledAtoms;
}
