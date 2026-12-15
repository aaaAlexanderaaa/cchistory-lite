/**
 * Role: Cross-session deduplication (Claude token usage, Pi relocated child-file
 * atom resolution, Antigravity session usage reconciliation) and canonical
 * session interpretation orchestration for collected probe inputs.
 * Out of scope: Filesystem capture, container decoding, and streaming events.
 */
import path from "node:path";
import type {
  AskUserQuestionTurn,
  AtomEdge,
  CapturedBlob,
  ConversationAtom,
  DerivedCandidate,
  InterpretParsedSession,
  LossAuditRecord,
  RawRecord,
  SessionProjection,
  SourceFragment,
  TurnContextProjection,
  UserTurnProjection,
} from "@cchistory/domain";
import { reconcileAntigravitySessionUsage } from "../platforms/antigravity/session-usage.js";
import { dedupeClaudeCodeTokenUsageFragments } from "./parser-fragments.js";
import { hasAntigravitySqliteConversation } from "./probe-session-merge.js";
import { buildAskUserQuestionTurns } from "./projections.js";
import type { ProcessingCoreResult, SessionBuildInput } from "./types.js";
import {
  appendAll,
  asString,
  collapseAntigravityUserTurnAtoms,
  compareTimeThenSeq,
  readGitProjectEvidence,
} from "./utils.js";

export async function processCollectedSessions(
  interpretSession: InterpretParsedSession,
  sessionsById: ReadonlyMap<string, SessionBuildInput>,
  orphanBlobs: readonly CapturedBlob[],
  sourceLossAudits: readonly LossAuditRecord[],
  options: { safeMode: boolean; retainRawRecords?: boolean; onInterpretedSession?: (count: number) => void },
): Promise<ProcessingCoreResult> {
  const blobs: CapturedBlob[] = [];
  const records: RawRecord[] = [];
  const fragments: SourceFragment[] = [];
  const atoms: ConversationAtom[] = [];
  const edges: AtomEdge[] = [];
  const candidates: DerivedCandidate[] = [];
  const sessions: SessionProjection[] = [];
  const turns: UserTurnProjection[] = [];
  const contexts: TurnContextProjection[] = [];
  const askUserQuestionTurns: AskUserQuestionTurn[] = [];
  const lossAudits: LossAuditRecord[] = [];

  const claudeInputs = [...sessionsById.values()].filter(
    (sessionInput) => sessionInput.draft.source_platform === "claude_code",
  );
  if (claudeInputs.length > 0) {
    const removedFragmentIds = dedupeClaudeCodeTokenUsageFragments(
      claudeInputs.flatMap((sessionInput) => sessionInput.fragments),
    );
    if (removedFragmentIds.size > 0) {
      for (const sessionInput of claudeInputs) {
        sessionInput.fragments = sessionInput.fragments.filter((fragment) => !removedFragmentIds.has(fragment.id));
        const removedAtomIds = new Set(
          sessionInput.atoms
            .filter((atom) => atom.fragment_refs.some((fragmentId) => removedFragmentIds.has(fragmentId)))
            .map((atom) => atom.id),
        );
        sessionInput.atoms = sessionInput.atoms.filter((atom) => !removedAtomIds.has(atom.id));
        sessionInput.edges = sessionInput.edges.filter(
          (edge) => !removedAtomIds.has(edge.from_atom_id) && !removedAtomIds.has(edge.to_atom_id),
        );
      }
    }
  }

  const piSessionAtomsByFile = new Map<string, readonly ConversationAtom[]>();
  const piSessionBlobsByFile = new Map<string, readonly CapturedBlob[]>();
  for (const input of sessionsById.values()) {
    if (input.draft.source_platform !== "pi" && input.draft.source_platform !== "oh_my_pi") continue;
    for (const blob of input.blobs) {
      piSessionAtomsByFile.set(blob.origin_path, input.atoms);
      piSessionBlobsByFile.set(blob.origin_path, input.blobs);
    }
  }
  const resolvePiRelocatedFile = (
    ref: string,
    ownerBlobs: readonly CapturedBlob[],
  ): { target: string; atoms: readonly ConversationAtom[] } | undefined => {
    const direct = piSessionAtomsByFile.get(ref);
    if (direct) return { target: ref, atoms: direct };
    // Relocate copied native trees only for descendants of the parent's uniquely named artifact dir.
    const native = ref.replaceAll("\\", "/");
    for (const blob of ownerBlobs) {
      const parent = path.basename(blob.origin_path, ".jsonl");
      const marker = `/${parent}/`;
      const offset = native.lastIndexOf(marker);
      if (offset < 0) continue;
      const parts = native.slice(offset + marker.length).split("/");
      if (parts.includes("..")) continue;
      const candidate = path.join(path.dirname(blob.origin_path), parent, ...parts);
      const relocated = piSessionAtomsByFile.get(candidate);
      if (relocated) return { target: candidate, atoms: relocated };
    }
    return undefined;
  };
  const buildPiChildAtomMap = (
    sessionInput: SessionBuildInput,
  ): ReadonlyMap<string, readonly ConversationAtom[]> | undefined => {
    if ((sessionInput.draft.source_platform !== "pi" && sessionInput.draft.source_platform !== "oh_my_pi") || !piSessionAtomsByFile.size) {
      return undefined;
    }
    const resolved = new Map<string, readonly ConversationAtom[]>();
    const queue: Array<{ atoms: readonly ConversationAtom[]; blobs: readonly CapturedBlob[] }> = [
      { atoms: sessionInput.atoms, blobs: sessionInput.blobs },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const atom of current.atoms) {
        const refs = atom.payload.child_session_files;
        if (!Array.isArray(refs)) continue;
        for (const ref of refs) {
          if (typeof ref !== "string" || resolved.has(ref)) continue;
          const hit = resolvePiRelocatedFile(ref, current.blobs);
          if (!hit) continue;
          resolved.set(ref, hit.atoms);
          const childBlobs = piSessionBlobsByFile.get(hit.target);
          if (childBlobs) queue.push({ atoms: hit.atoms, blobs: childBlobs });
        }
      }
    }
    return resolved.size > 0 ? resolved : undefined;
  };

  reconcileAntigravitySessionUsage(
    [...sessionsById.values()].filter((input) => input.draft.source_platform === "antigravity"),
  );
  for (const sessionInput of sessionsById.values()) {
    if (options.retainRawRecords === false) {
      sessionInput.records = sessionInput.records.map((record) =>
        record.raw_text_retained === false
          ? record
          : {
              ...record,
              raw_size_bytes: Buffer.byteLength(record.raw_json, "utf8"),
              raw_json: "",
              raw_text_retained: false,
            },
      );
    }
    sessionInput.atoms.sort(compareTimeThenSeq);
    if (sessionInput.draft.source_platform === "antigravity" && !hasAntigravitySqliteConversation(sessionInput)) {
      sessionInput.atoms = collapseAntigravityUserTurnAtoms(sessionInput.atoms);
    }

    const gitProjectEvidence = options.safeMode
      ? undefined
      : await readGitProjectEvidence(sessionInput.draft.working_directory);
    const header =
      sessionInput.draft.source_platform === "codex"
        ? sessionInput.fragments.find(
            (f) => f.fragment_kind === "session_meta" && f.payload.id === sessionInput.draft.source_session_id,
          )
        : undefined;
    const fork = asString(header?.payload.forked_from_id);
    const parent = fork && fork !== sessionInput.draft.source_session_id ? sessionsById.get(`sess:codex:${fork}`) : undefined;
    const interpreted = interpretSession({
      ...sessionInput,
      gitProjectEvidence,
      codexForkParentFragments: parent?.fragments,
      piSessionAtomsByFile: buildPiChildAtomMap(sessionInput),
    });

    appendAll(blobs, sessionInput.blobs);
    appendAll(records, sessionInput.records);
    appendAll(fragments, sessionInput.fragments);
    appendAll(atoms, sessionInput.atoms);
    appendAll(edges, interpreted.edges);
    appendAll(candidates, interpreted.candidates);
    appendAll(turns, interpreted.turns);
    appendAll(contexts, interpreted.contexts);
    if (interpreted.session) {
      sessions.push(interpreted.session);
      appendAll(
        askUserQuestionTurns,
        buildAskUserQuestionTurns(sessionInput.draft, sessionInput.atoms, sessionInput.edges),
      );
    }
    appendAll(lossAudits, sessionInput.loss_audits);
    options.onInterpretedSession?.(sessions.length);
  }

  appendAll(blobs, orphanBlobs);
  appendAll(lossAudits, sourceLossAudits);

  return {
    blobs,
    records,
    fragments,
    atoms,
    edges,
    candidates,
    sessions,
    turns,
    contexts,
    askUserQuestionTurns,
    lossAudits,
  };
}
