import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import test from "node:test";
import type {
  ProjectIdentity,
  SessionProjection,
  SessionRelatedWorkProjection,
  SourceFragment,
  SourceStatus,
  UserTurnProjection,
} from "@cchistory/domain";
import {
  auditProjectionConsistency,
  buildDirectoryScopedProjectTreeProjection,
  buildFallbackProjectObservationCandidates,
  buildSessionRelatedWorkIndex,
  boundSearchCanonicalText,
  buildProjectDisplayList,
  buildSearchPlan,
  compareTurnSearchResults,
  compareSessionsByRecency,
  compareTurnsByChronology,
  compareTurnsByRecency,
  computeRelevanceScore,
  computeUsageBreakdown,
  computeUsageOverview,
  computeUsageRollup,
  deriveProjectLinkSnapshot,
  filterProjectsByDirectoryScope,
  filterSessionsByDirectoryScope,
  filterTopLevelSessions,
  filterTurnsByDirectoryScope,
  findHighlights,
  MAX_HIGHLIGHTS_PER_TEXT,
  MAX_SCORE_HIGHLIGHT_HITS,
  matchesSearchCandidatePlan,
  materializeSearchCandidate,
  orderSessionsByLastMessage,
  resolveLatestTurnActivityAt,
  resolveTurnUsage,
  SEARCH_CANONICAL_TEXT_SCAN_BYTES,
  SEARCH_TRUNCATION_MARKER,
  searchSessionsInMemory,
  searchTurnsInMemory,
  sessionMatchesDirectoryScope,
  stripSearchTruncationMarker,
  summarizeSessionUsage,
  UNASSIGNED_PROJECT_KEY,
} from "./index.js";

test("projection audit accepts a coherent snapshot and reports cross-entity drift", () => {
  const source = createSource();
  const session = createSession(source);
  const turn = createTurn(source, session);
  const clean = auditProjectionConsistency({
    sources: [source],
    projects: [],
    sessions: [session],
    turns: [turn],
  });
  assert.deepEqual(clean, []);

  const broken = auditProjectionConsistency({
    sources: [source],
    projects: [],
    sessions: [{ ...session, turn_count: 2, primary_project_id: "project-missing" }],
    turns: [{
      ...turn,
      id: "turn-broken",
      turn_id: "turn-broken",
      turn_revision_id: "turn-broken:r1",
      session_id: "session-missing",
      project_id: "project-missing",
      link_state: "committed",
    }],
  });
  assert.deepEqual(
    new Set(broken.map((issue) => issue.code)),
    new Set(["session-primary-project", "missing-session", "missing-project", "session-turn-count"]),
  );
});

test("projection audit binds independent usage events to their own turn and checks totals", () => {
  const source = createSource();
  const session = createSession(source);
  const turn = createTurn(source, session);
  const tokenUsage = { input_tokens: 2, output_tokens: 3, total_tokens: 5 };
  turn.context_summary.token_usage = tokenUsage;
  turn.context_summary.total_tokens = 5;
  session.usage_events = [{ id: "call-one", turn_id: turn.id, created_at: turn.created_at, token_usage: tokenUsage },
    { id: "call-two", turn_id: null, created_at: turn.created_at, token_usage: tokenUsage }];
  const input = { sources: [source], projects: [], sessions: [session], turns: [turn] };
  assert.deepEqual(auditProjectionConsistency(input), []);
  assert.equal(summarizeSessionUsage([turn], session).total_tokens, 10);
  const broken = { ...session, usage_events: [
    { ...session.usage_events[0]!, token_usage: { total_tokens: 6 } },
    { ...session.usage_events[1]!, id: "call-one", turn_id: "other-session-turn" },
  ] };
  const codes = new Set(auditProjectionConsistency({ ...input, sessions: [broken] }).map(issue => issue.code));
  assert.ok(codes.has("duplicate-id"));
  assert.ok(codes.has("usage-event-turn-mismatch"));
  assert.ok(codes.has("usage-event-total-mismatch"));
  const missing = { ...session, usage_events: [session.usage_events[1]!] };
  assert.ok(auditProjectionConsistency({ ...input, sessions: [missing] })
    .some(issue => issue.code === "usage-event-total-mismatch"));
});

test("usage rollups preserve recorded call models and unique user-turn counts", () => {
  const source = createSource();
  const session = createSession(source);
  const turn = createTurn(source, session);
  turn.context_summary.primary_model = "model-a";
  turn.context_summary.token_usage = { input_tokens: 19, cached_input_tokens: 20, output_tokens: 8, total_tokens: 47 };
  turn.context_summary.total_tokens = 47;
  session.usage_events = [
    { id: "call-a", turn_id: turn.id, created_at: turn.created_at, model: "model-a",
      token_usage: { input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 5, total_tokens: 35 } },
    { id: "call-b", turn_id: turn.id, created_at: turn.created_at, model: "model-b",
      token_usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } },
    { id: "call-orphan", turn_id: null, created_at: turn.created_at, model: "model-b",
      token_usage: { input_tokens: 1, output_tokens: 4, total_tokens: 5 } },
    { id: "call-unknown", turn_id: turn.id, created_at: turn.created_at,
      token_usage: { input_tokens: 2, total_tokens: 2 } },
  ];
  const params = { filters: {}, listResolvedTurns: () => [turn], listResolvedSessions: () => [session],
    listSources: () => [source], listProjects: () => [] };
  const overview = computeUsageOverview(params);
  assert.equal(overview.total_tokens, 52);
  assert.equal(overview.total_turns, 1);
  assert.equal(overview.turns_with_token_usage, 1);
  assert.equal(overview.turns_with_primary_model, 1);
  const model = computeUsageRollup({ ...params, dimension: "model" });
  assert.deepEqual(model.rows.map(row => [row.key, row.total_tokens, row.turn_count]), [["model-a", 35, 1], ["model-b", 15, 1], ["unknown", 2, 1]]);
  for (const dimension of ["source", "project", "day"] as const) {
    const rollup = computeUsageRollup({ ...params, dimension });
    assert.equal(rollup.rows[0]?.turn_count, 1, dimension);
    assert.equal(rollup.rows[0]?.total_tokens, 52, dimension);
  }
  assert.equal(computeUsageOverview({ ...params, filters: { source_ids: ["other-source"] } }).total_tokens, 0);
  assert.equal(computeUsageOverview({ ...params, filters: { after_date: "2099-01-01" } }).total_tokens, 0);
});

test("projection audit covers duplicate identities, references, counts, order, and link state", () => {
  const source = createSource();
  const project = createProject("audit", { committedTurns: 1, candidateTurns: 1, sessions: 3 });
  const newerSession = {
    ...createSession(source),
    id: "session-newer",
    source_session_id: "native-newer",
    created_at: "2026-01-03T00:00:00.000Z",
    updated_at: "2026-01-03T00:00:00.000Z",
    turn_count: 1,
    primary_project_id: "project-missing-primary",
  };
  const olderSession = {
    ...createSession(source),
    id: "session-older",
    source_session_id: "native-older",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    turn_count: 1,
  };
  const newerTurn = {
    ...createTurn(source, newerSession),
    id: "turn-newer",
    revision_id: "turn-newer:r1",
    turn_id: "turn-newer",
    turn_revision_id: "turn-newer:r1",
    created_at: "2026-01-03T00:00:00.000Z",
    submission_started_at: "2026-01-03T00:00:00.000Z",
    last_context_activity_at: "2026-01-03T00:00:00.000Z",
    project_id: project.project_id,
    link_state: "unlinked" as const,
  };
  const olderTurn = {
    ...createTurn(source, olderSession),
    id: "turn-older",
    revision_id: "turn-older:r1",
    turn_id: "turn-older",
    turn_revision_id: "turn-older:r1",
    created_at: "2026-01-01T00:00:00.000Z",
    submission_started_at: "2026-01-01T00:00:00.000Z",
    last_context_activity_at: "2026-01-01T00:00:00.000Z",
    project_id: project.project_id,
    link_state: "committed" as const,
  };
  const missingReferenceTurn = {
    ...olderTurn,
    id: "turn-missing-reference",
    revision_id: "turn-missing-reference:r1",
    turn_id: "turn-missing-reference",
    turn_revision_id: "turn-missing-reference:r1",
    source_id: "source-missing",
    session_id: "session-missing",
    project_id: "project-missing",
    created_at: "2025-12-01T00:00:00.000Z",
    submission_started_at: "2025-12-01T00:00:00.000Z",
    last_context_activity_at: "2025-12-01T00:00:00.000Z",
  };
  const context = {
    turn_id: newerTurn.id,
    system_messages: [],
    assistant_replies: [],
    tool_calls: [],
    raw_event_refs: [],
  };

  const issues = auditProjectionConsistency({
    sources: [source, source],
    projects: [project, project],
    sessions: [olderSession, newerSession, newerSession],
    turns: [olderTurn, newerTurn, newerTurn, missingReferenceTurn],
    contexts: [context, context, { ...context, turn_id: "turn-context-missing" }],
  });

  assert.deepEqual(new Set(issues.map((issue) => issue.code)), new Set([
    "duplicate-id",
    "missing-source",
    "missing-session",
    "missing-project",
    "missing-context-turn",
    "session-turn-count",
    "session-primary-project",
    "project-turn-count",
    "project-session-count",
    "sessions-not-recency-ordered",
    "turns-not-recency-ordered",
    "projected-unlinked-turn",
    "project-last-activity",
  ]));
});

test("shared canonical helpers link, search, and aggregate one live turn", () => {
  const source = createSource();
  const session = createSession(source);
  const turn = createTurn(source, session);
  const linked = deriveProjectLinkSnapshot({
    sessions: [session],
    turns: [turn],
    candidates: [
      {
        id: "candidate-project-1",
        source_id: source.id,
        session_ref: session.id,
        candidate_kind: "project_observation",
        input_atom_refs: [],
        started_at: turn.created_at,
        ended_at: turn.created_at,
        rule_version: "test",
        evidence: {
          workspace_path: session.working_directory,
          workspace_path_normalized: session.working_directory,
          repo_root: session.working_directory,
          confidence: 0.9,
        },
      },
    ],
  });

  assert.equal(linked.projects.length, 1);
  assert.equal(linked.turns[0]?.link_state, "committed");

  const results = searchTurnsInMemory({
    turns: linked.turns,
    sessions: linked.sessions,
    projects: linked.projects,
    query: "par",
    limit: 10,
  });
  assert.equal(results.total, 1);
  assert.equal(results.results[0]?.turn.id, turn.id);

  const overview = computeUsageOverview({
    filters: { include_known_zero_token: true },
    listResolvedTurns: () => linked.turns,
    listResolvedSessions: () => linked.sessions,
    listSources: () => [source],
    listProjects: () => linked.projects,
  });
  assert.equal(overview.total_turns, 1);
  assert.equal(overview.total_tokens, 15);
});

test("project last activity follows the last real turn, not a scan-time empty-session observation", () => {
  const source = createSource();
  const realSession = { ...createSession(source), id: "session-real", turn_count: 1 };
  const stubSession = {
    ...createSession(source),
    id: "session-stub",
    title: undefined,
    turn_count: 0,
    created_at: "2026-08-30T08:17:51.260Z",
    updated_at: "2026-08-30T08:17:51.260Z",
  };
  const turn = {
    ...createTurn(source, realSession),
    id: "turn-real",
    turn_id: "turn-real",
    last_context_activity_at: "2026-08-27T16:59:11.110Z",
    submission_started_at: "2026-08-27T16:56:43.033Z",
  };
  const observation = (session: SessionProjection, endedAt: string) => ({
    id: `obs-${session.id}`,
    source_id: source.id,
    session_ref: session.id,
    candidate_kind: "project_observation" as const,
    input_atom_refs: [],
    started_at: endedAt,
    ended_at: endedAt,
    rule_version: "test",
    evidence: {
      workspace_path: session.working_directory,
      workspace_path_normalized: session.working_directory,
      repo_root: session.working_directory,
      confidence: 0.9,
    },
  });

  const linked = deriveProjectLinkSnapshot({
    sessions: [realSession, stubSession],
    turns: [turn],
    candidates: [
      observation(realSession, turn.last_context_activity_at),
      observation(stubSession, stubSession.updated_at),
    ],
  });

  assert.equal(linked.projects.length, 1);
  assert.equal(linked.projects[0]?.project_last_activity_at, "2026-08-27T16:59:11.110Z");
  assert.notEqual(linked.projects[0]?.project_last_activity_at, stubSession.updated_at);
  assert.equal(
    linked.sessions.find((session) => session.id === stubSession.id)?.primary_project_id,
    linked.projects[0]?.project_id,
  );
  assert.deepEqual(
    auditProjectionConsistency({
      sources: [source],
      projects: linked.projects,
      sessions: linked.sessions,
      turns: linked.turns,
    }),
    [],
  );
});

test("turn-less sessions and delegated children inherit canonical projects instead of falling into Unassigned usage", () => {
  const source = createSource();
  const parentSession: SessionProjection = {
    ...createSession(source),
    id: "session-parent",
    title: "Parent task",
    working_directory: "/workspace/alpha",
    turn_count: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:05:00.000Z",
  };
  const observedChild: SessionProjection = {
    ...createSession(source),
    id: "session-child-observed",
    title: "Observed subagent",
    working_directory: "/workspace/alpha",
    turn_count: 0,
    created_at: "2026-01-01T00:01:00.000Z",
    updated_at: "2026-01-01T00:02:00.000Z",
    usage_events: [
      {
        id: "ev-child-observed",
        turn_id: null,
        created_at: "2026-01-01T00:01:30.000Z",
        model: "gpt-5",
        token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      },
    ],
  };
  const cwdlessGrandchild: SessionProjection = {
    ...createSession(source),
    id: "session-grandchild-nocwd",
    title: "Nested subagent without cwd",
    working_directory: undefined,
    turn_count: 0,
    created_at: "2026-01-01T00:02:00.000Z",
    updated_at: "2026-01-01T00:03:00.000Z",
    usage_events: [
      {
        id: "ev-grandchild",
        turn_id: null,
        created_at: "2026-01-01T00:02:30.000Z",
        model: "gpt-5",
        token_usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
      },
    ],
  };
  const cwdlessChildWithTurn: SessionProjection = {
    ...createSession(source),
    id: "session-child-turn-nocwd",
    title: "Delegated child with turn but no cwd",
    working_directory: undefined,
    turn_count: 1,
    created_at: "2026-01-01T00:03:00.000Z",
    updated_at: "2026-01-01T00:04:00.000Z",
  };
  const emptyStubSession: SessionProjection = {
    ...createSession(source),
    id: "session-empty-stub",
    working_directory: "/workspace/beta-single",
    turn_count: 0,
    created_at: "2026-01-01T00:06:00.000Z",
    updated_at: "2026-01-01T00:06:00.000Z",
  };
  const usageOnlyTopLevel: SessionProjection = {
    ...createSession(source),
    id: "session-usage-fallback",
    working_directory: "/workspace/gamma",
    turn_count: 0,
    created_at: "2026-01-01T00:07:00.000Z",
    updated_at: "2026-01-01T00:07:00.000Z",
    usage_events: [
      {
        id: "ev-fallback",
        turn_id: null,
        created_at: "2026-01-01T00:07:00.000Z",
        model: "gpt-5",
        token_usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 },
      },
    ],
  };

  const parentTurn: UserTurnProjection = {
    ...createTurn(source, parentSession),
    id: "turn-parent",
    turn_id: "turn-parent",
    created_at: "2026-01-01T00:00:00.000Z",
    submission_started_at: "2026-01-01T00:00:00.000Z",
    last_context_activity_at: "2026-01-01T00:05:00.000Z",
  };
  const childTurn: UserTurnProjection = {
    ...createTurn(source, cwdlessChildWithTurn),
    id: "turn-child-nocwd",
    turn_id: "turn-child-nocwd",
    created_at: "2026-01-01T00:03:00.000Z",
    submission_started_at: "2026-01-01T00:03:00.000Z",
    last_context_activity_at: "2026-01-01T00:04:00.000Z",
  };

  const makeDelegated = (parentId: string, childId: string): SessionRelatedWorkProjection => ({
    id: `rel:${parentId}:${childId}`,
    query_session_ref: childId,
    source_id: source.id,
    source_platform: source.platform,
    source_session_ref: childId,
    evidence_session_ref: childId,
    parent_session_ref: parentId,
    child_session_ref: childId,
    relation_kind: "delegated_session",
    target_kind: "session",
    direction: "inbound",
    target_session_ref: parentId,
    transcript_primary: true,
    evidence_confidence: 0.95,
    created_at: "2026-01-01T00:01:00.000Z",
    updated_at: "2026-01-01T00:01:00.000Z",
    fragment_refs: [],
    raw_detail: {},
  });

  const relatedWork: SessionRelatedWorkProjection[] = [
    makeDelegated(parentSession.id, observedChild.id),
    makeDelegated(observedChild.id, cwdlessGrandchild.id),
    makeDelegated(parentSession.id, cwdlessChildWithTurn.id),
  ];

  const baseCandidates = [
    {
      id: "obs-parent",
      source_id: source.id,
      session_ref: parentSession.id,
      candidate_kind: "project_observation" as const,
      input_atom_refs: [],
      started_at: parentTurn.created_at,
      ended_at: parentTurn.last_context_activity_at,
      rule_version: "test",
      evidence: {
        workspace_path: "/workspace/alpha",
        workspace_path_normalized: "/workspace/alpha",
        repo_root: "/workspace/alpha",
        confidence: 0.9,
      },
    },
    {
      id: "obs-child-observed",
      source_id: source.id,
      session_ref: observedChild.id,
      candidate_kind: "project_observation" as const,
      input_atom_refs: [],
      started_at: observedChild.created_at,
      ended_at: observedChild.updated_at,
      rule_version: "test",
      evidence: {
        workspace_path: "/workspace/alpha",
        workspace_path_normalized: "/workspace/alpha",
        repo_root: "/workspace/alpha",
        confidence: 0.9,
      },
    },
  ];

  const allSessions = orderSessionsByLastMessage(
    [parentSession, observedChild, cwdlessGrandchild, cwdlessChildWithTurn, emptyStubSession, usageOnlyTopLevel],
    [childTurn, parentTurn],
  );
  const fallbackCandidates = buildFallbackProjectObservationCandidates({
    sessions: allSessions,
    turns: [childTurn, parentTurn],
    candidates: baseCandidates,
    sources: [source],
    selectBlobsByIds: () => [],
  });
  // Usage-bearing turn-less session gets a fallback candidate; empty stub does not.
  assert.equal(fallbackCandidates.some((c) => c.session_ref === usageOnlyTopLevel.id), true);
  assert.equal(fallbackCandidates.some((c) => c.session_ref === emptyStubSession.id), false);

  const linked = deriveProjectLinkSnapshot({
    sessions: allSessions,
    turns: [childTurn, parentTurn],
    candidates: [...baseCandidates, ...fallbackCandidates],
    related_work: relatedWork,
  });

  const alphaProject = linked.projects.find((p) => p.primary_workspace_path === "/workspace/alpha");
  const gammaProject = linked.projects.find((p) => p.primary_workspace_path === "/workspace/gamma");
  assert.ok(alphaProject);
  assert.ok(gammaProject);

  const sessionById = new Map(linked.sessions.map((s) => [s.id, s]));
  assert.equal(sessionById.get(parentSession.id)?.primary_project_id, alphaProject.project_id);
  assert.equal(sessionById.get(observedChild.id)?.primary_project_id, alphaProject.project_id);
  assert.equal(sessionById.get(cwdlessGrandchild.id)?.primary_project_id, alphaProject.project_id);
  assert.equal(sessionById.get(cwdlessChildWithTurn.id)?.primary_project_id, alphaProject.project_id);
  assert.equal(sessionById.get(usageOnlyTopLevel.id)?.primary_project_id, gammaProject.project_id);
  assert.equal(sessionById.get(emptyStubSession.id)?.primary_project_id, undefined);
  assert.equal(
    linked.turns.find((t) => t.id === childTurn.id)?.project_id,
    alphaProject.project_id,
  );

  // Zero projection issues across all linked projects, turns, and sessions.
  assert.deepEqual(
    auditProjectionConsistency({
      sources: [source],
      projects: linked.projects,
      sessions: linked.sessions,
      turns: linked.turns,
    }),
    [],
  );

  // Usage breakdown attributes every token to its real project (zero Unassigned tokens)
  // and keeps family project labels resolved to the parent project.
  const breakdown = computeUsageBreakdown({
    filters: { include_known_zero_token: true },
    listResolvedTurns: () => linked.turns,
    listResolvedSessions: () => linked.sessions,
    listSources: () => [source],
    listProjects: () => linked.projects,
    listRelatedWork: () => relatedWork,
  });
  assert.equal(
    breakdown.by_project.rows.find((row) => row.key === UNASSIGNED_PROJECT_KEY),
    undefined,
  );
  assert.equal(
    breakdown.by_project.rows.find((row) => row.key === alphaProject.project_id)?.total_tokens,
    15 + 15 + 120 + 60,
  );
  assert.equal(
    breakdown.by_project.rows.find((row) => row.key === gammaProject.project_id)?.total_tokens,
    35,
  );
  assert.equal(
    breakdown.diagnostics?.families.find((f) => f.parent_session_id === parentSession.id)?.project_label,
    alphaProject.display_name,
  );
});

test("in-memory search preserves exact totals and ranking while retaining only the requested page boundary", () => {
  const source = createSource();
  const session = createSession(source);
  const turns = Array.from({ length: 200 }, (_, index) => ({
    ...createTurn(source, session),
    id: `turn-search-page-${String(index).padStart(3, "0")}`,
    turn_id: `turn-search-page-${String(index).padStart(3, "0")}`,
    canonical_text: index % 3 === 0 ? "needle needle" : "needle",
    submission_started_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  }));
  const nowMs = Date.parse("2026-02-01T00:00:00.000Z");
  const expected = turns
    .map((turn) => ({
      turn,
      session,
      project: undefined,
      highlights: findHighlights(turn.canonical_text, "needle"),
      relevance_score: computeRelevanceScore(turn, findHighlights(turn.canonical_text, "needle"), nowMs),
    }))
    .sort(compareTurnSearchResults);

  const actual = searchTurnsInMemory({
    turns: [...turns].reverse(),
    sessions: [session],
    projects: [],
    query: "needle",
    offset: 73,
    limit: 11,
    now_ms: nowMs,
  });

  assert.equal(actual.total, turns.length);
  assert.deepEqual(
    actual.results.map((entry) => entry.turn.id),
    expected.slice(73, 84).map((entry) => entry.turn.id),
  );
  assert.deepEqual(searchTurnsInMemory({
    turns,
    sessions: [session],
    projects: [],
    query: "needle",
    offset: 150,
    limit: 0,
    now_ms: nowMs,
  }), { results: [], total: turns.length });
});

test("session search folds matching turns, ranks titles first, and hides delegated children", () => {
  const source = createSource();
  const parent = {
    ...createSession(source),
    id: "session-parent",
    title: "Nest Grok subagent sessions under parent",
    updated_at: "2026-01-02T00:00:00.000Z",
  };
  const child = {
    ...createSession(source),
    id: "session-child",
    title: "Explore helper",
    updated_at: "2026-01-02T00:01:00.000Z",
  };
  const sibling = {
    ...createSession(source),
    id: "session-sibling",
    title: "Unrelated parser work",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  const parentTurn = {
    ...createTurn(source, parent),
    id: "turn-parent",
    turn_id: "turn-parent",
    canonical_text: "Wire delegated_session into Grok subagent directories.",
    submission_started_at: "2026-01-02T00:00:00.000Z",
  };
  const childTurn = {
    ...createTurn(source, child),
    id: "turn-child",
    turn_id: "turn-child",
    canonical_text: "Wire delegated_session into Grok subagent directories.",
    submission_started_at: "2026-01-02T00:01:00.000Z",
  };
  const siblingTurn = {
    ...createTurn(source, sibling),
    id: "turn-sibling",
    turn_id: "turn-sibling",
    canonical_text: "Review parser behavior",
    submission_started_at: "2026-01-01T00:00:00.000Z",
  };
  const relatedWork = [{
    id: "related-child",
    query_session_ref: child.id,
    source_id: source.id,
    source_platform: "codex" as const,
    source_session_ref: child.id,
    relation_kind: "delegated_session" as const,
    target_kind: "session" as const,
    direction: "inbound" as const,
    child_session_ref: child.id,
    parent_session_ref: parent.id,
    transcript_primary: true,
    created_at: "2026-01-02T00:01:00.000Z",
    updated_at: "2026-01-02T00:01:00.000Z",
    evidence_confidence: 0.9,
    fragment_refs: [],
    raw_detail: {},
  }];

  const titleHits = searchSessionsInMemory({
    turns: [parentTurn, childTurn, siblingTurn],
    sessions: [parent, child, sibling],
    projects: [],
    related_work: relatedWork,
    query: "Nest Grok",
    limit: 10,
  });
  assert.equal(titleHits.total, 1);
  assert.deepEqual(titleHits.results.map((entry) => entry.session.id), [parent.id]);
  assert.equal(titleHits.results[0]?.match_field, "title");

  const textHits = searchSessionsInMemory({
    turns: [parentTurn, childTurn, siblingTurn],
    sessions: [parent, child, sibling],
    projects: [],
    related_work: relatedWork,
    query: "delegated_session",
    limit: 10,
  });
  assert.equal(textHits.total, 1);
  assert.equal(textHits.results[0]?.session.id, parent.id);
  assert.equal(textHits.results[0]?.best_turn?.id, parentTurn.id);
  assert.equal(textHits.results[0]?.match_field, "text");

  const turnHits = searchTurnsInMemory({
    turns: [parentTurn, siblingTurn, {
      ...siblingTurn,
      id: "turn-sibling-2",
      turn_id: "turn-sibling-2",
      canonical_text: "Later parser notes",
      submission_started_at: "2026-01-01T00:02:00.000Z",
    }],
    sessions: [parent, sibling],
    projects: [],
    query: "Unrelated parser work",
    limit: 10,
  });
  assert.equal(turnHits.total, 1);
  assert.equal(turnHits.results[0]?.turn.id, "turn-sibling-2");
  assert.equal(turnHits.results[0]?.match_field, "title");

  const titledOnly = {
    ...createSession(source),
    id: "session-title-only",
    title: "Parser work",
    updated_at: "2026-01-03T00:00:00.000Z",
  };
  const titledWithBody = {
    ...createSession(source),
    id: "session-title-and-body",
    title: "Parser work",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  const bodyTurn = {
    ...createTurn(source, titledWithBody),
    id: "turn-title-and-body",
    turn_id: "turn-title-and-body",
    canonical_text: "Parser work on the retry path",
    submission_started_at: "2026-01-01T00:00:00.000Z",
  };
  const ranked = searchSessionsInMemory({
    turns: [bodyTurn],
    sessions: [titledOnly, titledWithBody],
    projects: [],
    query: "Parser work",
    limit: 10,
    now_ms: Date.parse("2026-02-01T00:00:00.000Z"),
  });
  assert.deepEqual(ranked.results.map((entry) => entry.session.id), [titledWithBody.id, titledOnly.id]);
});

test("shared read ordering uses stable IDs to break timestamp ties", () => {
  const source = createSource();
  const session = createSession(source);
  const sessionA = { ...session, id: "session-a" };
  const sessionB = { ...session, id: "session-b" };
  assert.deepEqual([sessionB, sessionA].sort(compareSessionsByRecency).map((entry) => entry.id), ["session-a", "session-b"]);

  const turn = createTurn(source, session);
  const turnA = { ...turn, id: "turn-a", turn_id: "turn-a" };
  const turnB = { ...turn, id: "turn-b", turn_id: "turn-b" };
  assert.deepEqual([turnB, turnA].sort(compareTurnsByRecency).map((entry) => entry.id), ["turn-a", "turn-b"]);
  assert.deepEqual([turnB, turnA].sort(compareTurnsByChronology).map((entry) => entry.id), ["turn-a", "turn-b"]);
  assert.equal(resolveLatestTurnActivityAt([]), undefined);
  assert.equal(
    resolveLatestTurnActivityAt([
      { ...turnA, submission_started_at: "2026-01-03T00:00:00.000Z", last_context_activity_at: "2026-01-03T00:01:00.000Z" },
      { ...turnB, submission_started_at: "2026-01-01T00:00:00.000Z", last_context_activity_at: "2026-01-04T00:00:00.000Z" },
      { ...turnA, id: "turn-c", turn_id: "turn-c", submission_started_at: "2026-01-02T00:00:00.000Z", last_context_activity_at: "2026-01-02T00:05:00.000Z" },
    ]),
    "2026-01-04T00:00:00.000Z",
  );
});

test("shared session ordering follows real message activity instead of native update metadata", () => {
  const source = createSource();
  const template = createSession(source);
  const geminiPending = {
    ...template,
    id: "session-gemini-pending",
    source_platform: "gemini" as const,
    updated_at: "2026-12-31T23:59:59.000Z",
  };
  const codexRecent = {
    ...template,
    id: "session-codex-recent",
    updated_at: "2026-01-02T00:00:00.000Z",
  };
  const turnlessMetadata = {
    ...template,
    id: "session-turnless-metadata",
    updated_at: "2027-01-01T00:00:00.000Z",
    turn_count: 0,
  };
  const geminiTurn = {
    ...createTurn(source, geminiPending),
    id: "turn-gemini-pending",
    revision_id: "turn-gemini-pending:r1",
    turn_id: "turn-gemini-pending",
    turn_revision_id: "turn-gemini-pending:r1",
    session_id: geminiPending.id,
    last_context_activity_at: "2026-01-01T12:00:00.000Z",
    context_summary: {
      assistant_reply_count: 0,
      tool_call_count: 0,
      has_errors: false,
      zero_token_reason: "no_assistant_reply" as const,
    },
  };
  const codexTurn = {
    ...createTurn(source, codexRecent),
    id: "turn-codex-recent",
    revision_id: "turn-codex-recent:r1",
    turn_id: "turn-codex-recent",
    turn_revision_id: "turn-codex-recent:r1",
    session_id: codexRecent.id,
    last_context_activity_at: "2026-01-03T12:00:00.000Z",
  };

  assert.deepEqual(
    orderSessionsByLastMessage(
      [geminiPending, turnlessMetadata, codexRecent],
      [geminiTurn, codexTurn],
    ).map((session) => session.id),
    [codexRecent.id, geminiPending.id, turnlessMetadata.id],
  );
});

test("shared canonical related-work projection resolves delegated sessions and automation runs", () => {
  const source = createSource();
  const parent = {
    ...createSession(source),
    id: "sess:factory_droid:parent-native",
    source_session_id: "parent-native",
    title: "Parent session",
    canonical_title: "Canonical parent session",
  };
  const child = {
    ...createSession(source),
    id: "sess:factory_droid:child-native",
    source_session_id: "child-native",
    title: "Child session",
    canonical_title: "Canonical child session",
  };
  const fragments: SourceFragment[] = [
    {
      id: "fragment-delegated",
      source_id: source.id,
      session_ref: child.id,
      record_id: "record-delegated",
      seq_no: 1,
      fragment_kind: "session_relation",
      time_key: "2026-01-01T00:00:01.000Z",
      payload: {
        callingSessionId: "parent-native",
        child_session_id: "child-native",
        agentId: "worker-1",
      },
      raw_refs: [],
      source_format_profile_id: "factory:test:v1",
    },
    {
      id: "fragment-automation",
      source_id: source.id,
      session_ref: child.id,
      record_id: "record-automation",
      seq_no: 2,
      fragment_kind: "session_relation",
      time_key: "2026-01-01T00:00:02.000Z",
      payload: {
        relation_kind: "automation_run",
        parent_id: "parent-native",
        job_id: "job-1",
        session_key: "run-1",
      },
      raw_refs: [],
      source_format_profile_id: "factory:test:v1",
    },
  ];

  const relatedBySession = buildSessionRelatedWorkIndex([parent, child], fragments);
  assert.deepEqual(
    relatedBySession.get(parent.id)?.map((entry) => [entry.relation_kind, entry.direction, entry.target_session_ref]),
    [
      ["delegated_session", "outbound", child.id],
      ["automation_run", "outbound", parent.id],
    ],
  );
  assert.deepEqual(
    relatedBySession.get(child.id)?.map((entry) => [entry.relation_kind, entry.direction, entry.target_session_ref]),
    [
      ["delegated_session", "inbound", parent.id],
      ["automation_run", "self", parent.id],
    ],
  );
  assert.deepEqual(
    relatedBySession.get(parent.id)?.map((entry) => [entry.title, entry.canonical_title]),
    [
      ["Child session", "Canonical child session"],
      ["Child session", "Canonical child session"],
    ],
  );
});

test("shared canonical related-work projection preserves an outbound edge with an absent child endpoint", () => {
  const source = createSource();
  const parent = createSession(source);
  const fragments: SourceFragment[] = [{
    id: "fragment-parent-outbound",
    source_id: source.id,
    session_ref: parent.id,
    record_id: "record-parent-outbound",
    seq_no: 1,
    fragment_kind: "session_relation",
    time_key: "2026-01-01T00:00:01.000Z",
    payload: {
      parent_uuid: parent.id,
      child_session_id: "sess:factory_droid:child-native",
      is_sidechain: true,
    },
    raw_refs: [],
    source_format_profile_id: "factory:test:v1",
  }];

  assert.deepEqual(
    buildSessionRelatedWorkIndex([parent], fragments).get(parent.id)?.map((entry) => [
      entry.direction,
      entry.target_session_ref,
    ]),
    [["outbound", "sess:factory_droid:child-native"]],
  );
});

test("top-level session collections exclude resolved delegated children on every platform", () => {
  const source = createSource();
  const parent = { ...createSession(source), id: "session-parent", source_session_id: "parent-native" };
  const child = { ...createSession(source), id: "session-child", source_session_id: "child-native" };
  const ordinary = { ...createSession(source), id: "session-ordinary", source_session_id: "ordinary-native" };
  const grokParent = {
    ...createSession(source),
    id: "sess:grok:parent-native",
    source_session_id: "parent-native",
    source_platform: "grok" as const,
  };
  const grokChild = {
    ...createSession(source),
    id: "sess:grok:child-native",
    source_session_id: "child-native",
    source_platform: "grok" as const,
  };
  const claudeSession = {
    ...createSession(source),
    id: "sess:claude_code:claude-native",
    source_session_id: "claude-native",
    source_platform: "claude_code" as const,
  };
  const relation: SourceFragment = {
    id: "fragment-delegated-child",
    source_id: source.id,
    session_ref: child.id,
    record_id: "record-delegated-child",
    seq_no: 0,
    fragment_kind: "session_relation",
    time_key: "2026-01-01T00:00:01.000Z",
    payload: {
      parent_uuid: parent.source_session_id,
      child_session_id: child.source_session_id,
      is_sidechain: true,
    },
    raw_refs: [],
    source_format_profile_id: "codex:test:v1",
  };
  const grokRelation: SourceFragment = {
    id: "fragment-grok-delegated-child",
    source_id: source.id,
    session_ref: grokChild.id,
    record_id: "record-grok-delegated-child",
    seq_no: 0,
    fragment_kind: "session_relation",
    time_key: "2026-01-01T00:00:02.000Z",
    payload: {
      parent_uuid: grokParent.source_session_id,
      child_session_id: grokChild.source_session_id,
      is_sidechain: true,
    },
    raw_refs: [],
    source_format_profile_id: "grok:test:v1",
  };
  const claudeMessageAncestry: SourceFragment = {
    id: "fragment-claude-parent-uuid",
    source_id: source.id,
    session_ref: claudeSession.id,
    record_id: "record-claude-parent-uuid",
    seq_no: 0,
    fragment_kind: "session_relation",
    time_key: "2026-01-01T00:00:03.000Z",
    payload: {
      parent_uuid: "message-uuid-not-a-session",
      is_sidechain: false,
    },
    raw_refs: [],
    source_format_profile_id: "claude:test:v1",
  };
  const sessions = [parent, child, ordinary, grokParent, grokChild, claudeSession];
  const relatedWork = [
    ...buildSessionRelatedWorkIndex(sessions, [relation, grokRelation, claudeMessageAncestry]).values(),
  ].flat();

  assert.deepEqual(
    filterTopLevelSessions(sessions, relatedWork).map((session) => session.id),
    [parent.id, ordinary.id, grokParent.id, claudeSession.id],
  );
  assert.equal(relatedWork.some((entry) =>
    entry.query_session_ref === parent.id && entry.direction === "outbound"
  ), true);
  assert.equal(relatedWork.some((entry) =>
    entry.query_session_ref === grokParent.id &&
    entry.direction === "outbound" &&
    entry.child_session_ref === grokChild.id
  ), true);
  assert.deepEqual(
    filterTopLevelSessions([grokChild], relatedWork.filter((entry) => entry.query_session_ref === grokChild.id))
      .map((session) => session.id),
    [grokChild.id],
  );

  const grokProject = {
    ...createProject("grok", { committedTurns: 2, sessions: 1 }),
    project_id: "project-grok",
  };
  const grokParentTurn = {
    ...createTurn(source, grokParent),
    id: "turn-grok-parent",
    turn_id: "turn-grok-parent",
    project_id: grokProject.project_id,
    link_state: "committed" as const,
  };
  const grokChildTurn = {
    ...createTurn(source, grokChild),
    id: "turn-grok-child",
    turn_id: "turn-grok-child",
    project_id: grokProject.project_id,
    link_state: "committed" as const,
  };
  const tree = buildDirectoryScopedProjectTreeProjection({
    projects: [grokProject],
    sessions: [grokParent, grokChild],
    turns: [grokParentTurn, grokChildTurn],
    relatedWork,
  });
  assert.deepEqual(tree.projects[0]?.sessions.map((session) => session.id), [grokParent.id]);
  assert.deepEqual(
    new Set(tree.projects[0]?.turns.map((turn) => turn.id)),
    new Set([grokParentTurn.id, grokChildTurn.id]),
  );
});

test("shared search materialization preserves complete canonical text while storage hints stay bounded", () => {
  const truncator = "...[truncated]";
  const utf8CutPrefix = "a".repeat(
    SEARCH_CANONICAL_TEXT_SCAN_BYTES - Buffer.byteLength(truncator, "utf8") - 1,
  );
  assert.equal(
    boundSearchCanonicalText(`${utf8CutPrefix}🙂${"z".repeat(100)}`),
    `${utf8CutPrefix}${truncator}`,
  );

  const source = createSource();
  const session = {
    ...createSession(source),
    resume_working_directory: "/workspace/resumed-parser",
    source_native_project_ref: "native-parser-ref",
  };
  const turn = {
    ...createTurn(source, session),
    canonical_text: `${"a".repeat(SEARCH_CANONICAL_TEXT_SCAN_BYTES)} tail-only-token`,
    path_text: "/turn/path turn-path",
  };
  const projectObservation = {
    id: "candidate-search-project",
    source_id: source.id,
    session_ref: session.id,
    candidate_kind: "project_observation" as const,
    input_atom_refs: [],
    started_at: turn.created_at,
    ended_at: turn.created_at,
    rule_version: "test",
    evidence: {
      workspace_path: "/observed/workspace",
      workspace_path_normalized: "/observed/workspace-normalized",
      repo_root: "/observed/repo-root",
      repo_remote: "https://example.test/search-parity.git",
      repo_fingerprint: "fingerprint-search-parity",
      source_native_project_ref: "observed-native-ref",
    },
  };

  const candidate = materializeSearchCandidate({
    turn,
    session,
    project_observation_candidates: [projectObservation],
  });
  assert.equal(candidate.canonical_text, turn.canonical_text);
  assert.ok(Buffer.byteLength(candidate.canonical_text ?? "", "utf8") > SEARCH_CANONICAL_TEXT_SCAN_BYTES);
  const expectedPathParts = [
    "/turn/path",
    session.working_directory,
    session.resume_working_directory,
    session.source_native_project_ref,
    "/observed/workspace",
    "/observed/workspace-normalized",
    "/observed/repo-root",
    "https://example.test/search-parity.git",
    "fingerprint-search-parity",
    "observed-native-ref",
  ].filter((value): value is string => Boolean(value));
  for (const expectedPathPart of expectedPathParts) {
    assert.ok(candidate.path_text?.includes(expectedPathPart), `missing search path field ${expectedPathPart}`);
  }

  assert.equal(searchTurnsInMemory({
    turns: [turn],
    sessions: [session],
    projects: [],
    candidates: [projectObservation],
    query: "tail-only-token",
  }).total, 1);
  assert.equal(searchTurnsInMemory({
    turns: [turn],
    sessions: [session],
    projects: [],
    candidates: [projectObservation],
    query: "fingerprint-search-parity",
  }).total, 1);
});

test("findHighlights and relevance scoring stay bounded on multi-megabyte prompts while preserving tail hits and title priority", () => {
  const source = createSource();
  const titleSession = {
    ...createSession(source),
    id: "sess-title-match",
    title: "a short title match",
    canonical_title: "a short title match",
  };
  const titleTurn = {
    ...createTurn(source, titleSession),
    id: "turn-title-match",
    turn_id: "turn-title-match",
    canonical_text: "body without the query letter zzz",
    submission_started_at: "2026-01-01T00:00:00.000Z",
  };
  const hugeSession = {
    ...createSession(source),
    id: "sess-huge-body",
    title: "unlinked xyz prompt",
    canonical_title: "unlinked xyz prompt",
  };
  const hugeBody = `${"a b ".repeat(1_250_000)}tail-only-needle`;
  const hugeTurn = {
    ...createTurn(source, hugeSession),
    id: "turn-huge-body",
    turn_id: "turn-huge-body",
    canonical_text: hugeBody,
    submission_started_at: "2026-01-02T00:00:00.000Z",
  };

  const denseHighlights = findHighlights(hugeBody, "a");
  assert.equal(denseHighlights.length, MAX_HIGHLIGHTS_PER_TEXT);

  const multiTermHighlights = findHighlights(hugeBody, "a tail-only-needle");
  assert.ok(multiTermHighlights.length <= MAX_HIGHLIGHTS_PER_TEXT);
  assert.ok(
    multiTermHighlights.some((h) => h.start === 5_000_000 && h.end === 5_000_000 + "tail-only-needle".length),
    "multi-term highlights must keep rare tail term offsets past 5 MB",
  );

  const nowMs = Date.parse("2026-01-03T00:00:00.000Z");
  const cappedScore = computeRelevanceScore(hugeTurn, denseHighlights, nowMs, "text");
  const atCapScore = computeRelevanceScore(hugeTurn, denseHighlights.slice(0, MAX_SCORE_HIGHLIGHT_HITS), nowMs, "text");
  assert.equal(cappedScore, atCapScore);
  assert.ok(cappedScore < 1000, "body highlight count must never drown TITLE_SCORE");

  const turnSearch = searchTurnsInMemory({
    turns: [hugeTurn, titleTurn],
    sessions: [hugeSession, titleSession],
    projects: [],
    query: "a",
    now_ms: nowMs,
  });
  assert.equal(turnSearch.total, 2);
  assert.equal(turnSearch.results[0]?.turn.id, titleTurn.id);
  assert.equal(turnSearch.results[1]?.highlights.length, MAX_HIGHLIGHTS_PER_TEXT);

  const sessionSearch = searchSessionsInMemory({
    turns: [hugeTurn, titleTurn],
    sessions: [hugeSession, titleSession],
    projects: [],
    query: "a",
    now_ms: nowMs,
  });
  assert.equal(sessionSearch.total, 2);
  assert.equal(sessionSearch.results[0]?.session.id, titleSession.id);
  assert.equal(sessionSearch.results[1]?.highlights.length, MAX_HIGHLIGHTS_PER_TEXT);

  const tailSessionSearch = searchSessionsInMemory({
    turns: [hugeTurn],
    sessions: [hugeSession],
    projects: [],
    query: "a tail-only-needle",
    now_ms: nowMs,
  });
  assert.equal(tailSessionSearch.total, 1);
  assert.ok(
    tailSessionSearch.results[0]?.highlights.some((h) => h.start === 5_000_000),
    "session search must reuse bounded multi-term highlights including tail offsets",
  );
});

test("shared project display projection hides zero-turn projects and orders the most useful projects first", () => {
  const projects = [
    createProject("empty", { committedTurns: 0, candidateTurns: 0, sessions: 4 }),
    createProject("one-turn", { committedTurns: 1, sessions: 1 }),
    createProject("recent-two-turns", {
      committedTurns: 2,
      sessions: 1,
      lastActivityAt: "2026-01-03T00:00:00.000Z",
    }),
    createProject("more-sessions", {
      committedTurns: 2,
      sessions: 2,
      lastActivityAt: "2026-01-01T00:00:00.000Z",
    }),
  ];

  assert.deepEqual(
    buildProjectDisplayList(projects).map((project) => project.project_id),
    ["project-more-sessions", "project-recent-two-turns", "project-one-turn"],
  );
  assert.deepEqual(projects.map((project) => project.project_id), [
    "project-empty",
    "project-one-turn",
    "project-recent-two-turns",
    "project-more-sessions",
  ]);
});

function createProject(
  name: string,
  options: {
    committedTurns: number;
    candidateTurns?: number;
    sessions: number;
    lastActivityAt?: string;
  },
): ProjectIdentity {
  const timestamp = options.lastActivityAt ?? "2026-01-02T00:00:00.000Z";
  return {
    project_id: `project-${name}`,
    project_revision_id: `project-${name}:r1`,
    display_name: name,
    slug: name,
    linkage_state: "committed",
    confidence: 1,
    link_reason: "manual_override",
    manual_override_status: "applied",
    source_platforms: ["codex"],
    host_ids: ["host-test"],
    committed_turn_count: options.committedTurns,
    candidate_turn_count: options.candidateTurns ?? 0,
    session_count: options.sessions,
    project_last_activity_at: timestamp,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

test("search plan helpers are exported so Full and Lite interpret one query identically", () => {
  const plan = buildSearchPlan("  Fix BUG-42  ");
  assert.equal(plan.normalizedQuery, "fix bug-42");
  assert.deepEqual(plan.terms, [
    { value: "fix", mode: "prefix" },
    { value: "bug-42", mode: "literal" },
  ]);
  assert.equal(matchesSearchCandidatePlan({ canonical_text: "Fixed bug-42 today" }, plan), true);
  assert.equal(matchesSearchCandidatePlan({ path_text: "/repos/bug-42 fix" }, plan), true);
  assert.equal(matchesSearchCandidatePlan({ canonical_text: "fixed something else" }, plan), false);

  const oversized = `needle ${"x".repeat(SEARCH_CANONICAL_TEXT_SCAN_BYTES)}`;
  const bounded = boundSearchCanonicalText(oversized);
  assert.ok(bounded.endsWith(SEARCH_TRUNCATION_MARKER));
  const stripped = stripSearchTruncationMarker(bounded);
  assert.ok(!stripped.endsWith(SEARCH_TRUNCATION_MARKER));
  assert.ok(stripped.startsWith("needle "));
  assert.equal(stripSearchTruncationMarker("plain text"), "plain text");
});

test("directory scope uses path boundaries and canonical session relationships", () => {
  const source = createSource();
  const apiSession = {
    ...createSession(source),
    id: "session-api",
    working_directory: "/work/app/api/",
    primary_project_id: "project-app",
  };
  const webSession = {
    ...createSession(source),
    id: "session-web",
    working_directory: "/work/app2/web",
    primary_project_id: "project-other",
  };
  const unknownSession = { ...createSession(source), id: "session-unknown", working_directory: undefined };
  const apiTurn = { ...createTurn(source, apiSession), id: "turn-api", turn_id: "turn-api", project_id: "project-app" };
  const webTurn = { ...createTurn(source, webSession), id: "turn-web", turn_id: "turn-web", project_id: "project-other" };
  const appProject = {
    ...createProject("app", { committedTurns: 1, sessions: 1 }),
    primary_workspace_path: "/work/app",
  };
  const otherProject = {
    ...createProject("other", { committedTurns: 1, sessions: 1 }),
    primary_workspace_path: "/work/app2",
  };

  assert.equal(sessionMatchesDirectoryScope(apiSession, "/work/app"), true);
  assert.equal(sessionMatchesDirectoryScope(webSession, "/work/app"), false);
  assert.equal(sessionMatchesDirectoryScope(unknownSession, "/work/app"), false);
  assert.equal(sessionMatchesDirectoryScope(apiSession, "/WORK/APP", { platform: "darwin" }), true);
  assert.deepEqual(
    filterSessionsByDirectoryScope([webSession, unknownSession, apiSession], "/work/app").map((entry) => entry.id),
    ["session-api"],
  );
  assert.deepEqual(
    filterTurnsByDirectoryScope([webTurn, apiTurn], [apiSession, webSession], "/work/app").map((entry) => entry.id),
    ["turn-api"],
  );
  assert.deepEqual(
    filterProjectsByDirectoryScope({
      projects: [otherProject, appProject],
      sessions: [apiSession, webSession],
      turns: [apiTurn, webTurn],
      directoryScope: "/work/app/api",
    }).map((entry) => entry.project_id),
    ["project-app"],
  );
  const tree = buildDirectoryScopedProjectTreeProjection({
    projects: [otherProject, appProject],
    sessions: [apiSession, webSession, unknownSession],
    turns: [apiTurn, webTurn],
    directoryScope: "/work/app/api",
  });
  assert.deepEqual(tree.projects.map((entry) => entry.project.project_id), ["project-app"]);
  assert.deepEqual(tree.projects[0]?.sessions.map((entry) => entry.id), ["session-api"]);
  assert.deepEqual(tree.unlinkedSessions, []);
});

test("usage directory scope filters turns through their sessions", () => {
  const source = createSource();
  const includedSession = { ...createSession(source), id: "session-in", working_directory: "/workspace/parser" };
  const excludedSession = { ...createSession(source), id: "session-out", working_directory: "/workspace/parser2" };
  const includedTurn = { ...createTurn(source, includedSession), id: "turn-in", turn_id: "turn-in" };
  const excludedTurn = { ...createTurn(source, excludedSession), id: "turn-out", turn_id: "turn-out" };
  const overview = computeUsageOverview({
    filters: { directory_scope: "/workspace/parser", include_known_zero_token: true },
    listResolvedTurns: () => [includedTurn, excludedTurn],
    listResolvedSessions: () => [includedSession, excludedSession],
    listSources: () => [source],
    listProjects: () => [],
  });
  assert.equal(overview.total_turns, 1);
  assert.equal(overview.total_tokens, 15);
});

test("canonical usage resolves option-B totals once and audits legacy summary drift", () => {
  const source = createSource();
  const session = createSession(source);
  const turn = {
    ...createTurn(source, session),
    context_summary: {
      ...createTurn(source, session).context_summary,
      token_usage: {
        input_tokens: 10,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 3,
        output_tokens: 4,
      },
      total_tokens: 999,
    },
  };

  const usage = resolveTurnUsage(turn);
  assert.equal(usage.cached_input_tokens, 23);
  assert.equal(usage.total_tokens, 37);
  assert.deepEqual(summarizeSessionUsage([turn]), {
    turns_with_token_usage: 1,
    total_tokens: 37,
  });
  assert.deepEqual(
    auditProjectionConsistency({ sources: [source], projects: [], sessions: [session], turns: [turn] })
      .map((issue) => issue.code),
    ["turn-usage-total-mismatch"],
  );

  const explicitStructuredTotal = {
    ...turn,
    context_summary: {
      ...turn.context_summary,
      token_usage: { ...turn.context_summary.token_usage, total_tokens: 41 },
    },
  };
  assert.equal(resolveTurnUsage(explicitStructuredTotal).total_tokens, 41);
});

function createSource(): SourceStatus {
  return {
    id: "src-live-test",
    slot_id: "codex",
    family: "local_runtime_sessions",
    platform: "codex",
    display_name: "Codex",
    base_dir: "/workspace/.codex/sessions",
    host_id: "host-test",
    last_sync: "2026-01-01T00:00:00.000Z",
    sync_status: "healthy",
    total_blobs: 1,
    total_records: 2,
    total_fragments: 2,
    total_atoms: 2,
    total_sessions: 1,
    total_turns: 1,
  };
}

function createSession(source: SourceStatus): SessionProjection {
  return {
    id: "session-live-test",
    source_id: source.id,
    source_platform: source.platform,
    host_id: source.host_id,
    title: "Parser work",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:01:00.000Z",
    turn_count: 1,
    model: "gpt-5",
    working_directory: "/workspace/parser",
    sync_axis: "current",
  };
}

function createTurn(source: SourceStatus, session: SessionProjection): UserTurnProjection {
  return {
    id: "turn-live-test",
    revision_id: "turn-live-test:r1",
    turn_id: "turn-live-test",
    turn_revision_id: "turn-live-test:r1",
    user_messages: [
      {
        id: "message-live-test",
        raw_text: "Review parser behavior",
        canonical_text: "Review parser behavior",
        display_segments: [{ type: "text", content: "Review parser behavior" }],
        sequence: 0,
        is_injected: false,
        created_at: "2026-01-01T00:00:00.000Z",
        atom_refs: ["atom-live-test"],
      },
    ],
    raw_text: "Review parser behavior",
    canonical_text: "Review parser behavior",
    display_segments: [{ type: "text", content: "Review parser behavior" }],
    created_at: "2026-01-01T00:00:00.000Z",
    submission_started_at: "2026-01-01T00:00:00.000Z",
    last_context_activity_at: "2026-01-01T00:01:00.000Z",
    session_id: session.id,
    source_id: source.id,
    link_state: "unlinked",
    sync_axis: "current",
    value_axis: "active",
    retention_axis: "keep_raw_and_derived",
    context_ref: "context-live-test",
    context_summary: {
      assistant_reply_count: 1,
      tool_call_count: 0,
      token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      total_tokens: 15,
      primary_model: "gpt-5",
      has_errors: false,
    },
    lineage: {
      atom_refs: ["atom-live-test"],
      candidate_refs: [],
      fragment_refs: [],
      record_refs: [],
      blob_refs: [],
    },
  };
}
