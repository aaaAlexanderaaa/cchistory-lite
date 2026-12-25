import type {
  DelegatedChildProjection,
  ProjectIdentity,
  SessionProjection,
  SessionRelatedWorkProjection,
  UserTurnProjection,
} from "@cchistory/domain";
import { resolveLatestTurnActivityAt } from "./read-order.js";

/**
 * Omit a session from collection and project-browser trees when its inbound
 * delegated-session parent resolves to a different session in this snapshot.
 * Message-level parentUuid ancestry and orphan children stay visible.
 */
export function filterTopLevelSessions(
  sessions: readonly SessionProjection[],
  relatedWork: readonly SessionRelatedWorkProjection[],
): SessionProjection[] {
  const sessionIds = new Set(sessions.map((session) => session.id));
  const delegatedChildIds = new Set(
    relatedWork
      .filter((entry) => {
        const parentSessionRef = entry.parent_session_ref;
        return (
          entry.relation_kind === "delegated_session" &&
          entry.direction === "inbound" &&
          entry.child_session_ref === entry.query_session_ref &&
          parentSessionRef !== undefined &&
          parentSessionRef !== entry.child_session_ref &&
          sessionIds.has(parentSessionRef)
        );
      })
      .map((entry) => entry.query_session_ref),
  );
  return sessions.filter((session) => !delegatedChildIds.has(session.id));
}

/**
 * Expand a seed set of session IDs downward along recorded delegated-session
 * edges (`related_work` and `delegated_children`), bounded to sessions present
 * in `knownSessionIds`.
 */
export function expandDelegatedSessionIds(
  seedSessionIds: ReadonlySet<string>,
  relatedWork: readonly SessionRelatedWorkProjection[],
  delegatedChildren: readonly DelegatedChildProjection[],
  knownSessionIds: ReadonlySet<string>,
): Set<string> {
  const selected = new Set<string>(seedSessionIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const rel of relatedWork) {
      if (
        rel.relation_kind === "delegated_session" &&
        rel.parent_session_ref &&
        rel.child_session_ref &&
        selected.has(rel.parent_session_ref) &&
        !selected.has(rel.child_session_ref) &&
        knownSessionIds.has(rel.child_session_ref)
      ) {
        selected.add(rel.child_session_ref);
        grew = true;
      }
    }
    for (const child of delegatedChildren) {
      if (
        selected.has(child.parent_session_ref) &&
        child.child_session_ref &&
        !selected.has(child.child_session_ref) &&
        knownSessionIds.has(child.child_session_ref)
      ) {
        selected.add(child.child_session_ref);
        grew = true;
      }
    }
  }
  return selected;
}

/**
 * Filter and recompute `ProjectIdentity` counts, platforms, linkage state, and
 * last-activity timestamps so a session-subset projection satisfies the same
 * canonical projection contract as a full snapshot.
 */
export function reconcileProjectsForSessionSubset(
  projects: readonly ProjectIdentity[],
  sessions: readonly SessionProjection[],
  turns: readonly UserTurnProjection[],
): ProjectIdentity[] {
  const referencedProjectIds = new Set<string>();
  const turnsByProjectId = new Map<string, UserTurnProjection[]>();
  const sessionsByProjectId = new Map<string, Set<SessionProjection>>();

  const addProjectSession = (projectId: string, session: SessionProjection) => {
    const set = sessionsByProjectId.get(projectId);
    if (set) set.add(session);
    else sessionsByProjectId.set(projectId, new Set([session]));
  };
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));

  for (const session of sessions) {
    if (session.primary_project_id) {
      referencedProjectIds.add(session.primary_project_id);
      addProjectSession(session.primary_project_id, session);
    }
  }
  for (const turn of turns) {
    if (!turn.project_id) continue;
    referencedProjectIds.add(turn.project_id);
    const bucket = turnsByProjectId.get(turn.project_id);
    if (bucket) bucket.push(turn);
    else turnsByProjectId.set(turn.project_id, [turn]);
    const session = sessionsById.get(turn.session_id);
    if (session) addProjectSession(turn.project_id, session);
  }

  return projects
    .filter((project) => referencedProjectIds.has(project.project_id))
    .map((project) => {
      const projectTurns = turnsByProjectId.get(project.project_id) ?? [];
      const projectSessions = [...(sessionsByProjectId.get(project.project_id) ?? [])];
      const committedTurnCount = projectTurns.filter((turn) => turn.link_state === "committed").length;
      const candidateTurnCount = projectTurns.filter((turn) => turn.link_state === "candidate").length;
      const sessionCount = new Set(projectTurns.map((turn) => turn.session_id)).size;
      const lastActivity =
        projectTurns.length > 0 ? resolveLatestTurnActivityAt(projectTurns) : project.project_last_activity_at;
      const sourcePlatforms =
        projectSessions.length > 0
          ? [...new Set(projectSessions.map((session) => session.source_platform))]
          : project.source_platforms;
      const linkageState =
        committedTurnCount > 0 ? "committed" : candidateTurnCount > 0 ? "candidate" : project.linkage_state;
      return {
        ...project,
        linkage_state: linkageState,
        source_platforms: sourcePlatforms,
        committed_turn_count: committedTurnCount,
        candidate_turn_count: candidateTurnCount,
        session_count: sessionCount,
        project_last_activity_at: lastActivity,
      };
    });
}
