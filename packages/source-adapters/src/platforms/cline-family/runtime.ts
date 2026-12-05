/**
 * Role: Parse normalized Cline and Roo Code seed records into canonical
 * SourceFragment and LossAuditRecord sequences without mutating source files.
 * Out of scope: Filesystem traversal, sibling companion reading, and snapshot projection.
 */
import type { FragmentKind, LossAuditRecord, RawRecord, SourceFragment } from "@cchistory/domain";
import type {
  CommonParseRuntimeHelpers,
  FragmentBuildContextLike,
  ParseRuntimeResult,
  SessionDraftLike,
  TokenUsageLike,
} from "../runtime-types.js";

export function parseClineFamilyRecord(
  context: FragmentBuildContextLike,
  record: RawRecord,
  parsed: Record<string, unknown>,
  draft: SessionDraftLike,
  helpers: CommonParseRuntimeHelpers,
): ParseRuntimeResult {
  const fragments: SourceFragment[] = [];
  const lossAudits: LossAuditRecord[] = [];
  const kind = helpers.asString(parsed.kind) ?? "unknown";
  const timeKey = helpers.coerceIso(parsed.timestamp) ?? record.observed_at ?? helpers.nowIso();

  const push = (fragmentKind: FragmentKind, payload: Record<string, unknown>): void => {
    fragments.push(helpers.createFragment(context, record, fragments.length, fragmentKind, timeKey, payload));
  };

  if (kind === "session") {
    const title = helpers.asString(parsed.title)?.trim();
    const cwd = helpers.asString(parsed.cwd);
    const model = helpers.asString(parsed.model)?.trim();
    const mode = helpers.asString(parsed.mode)?.trim();
    const parentTaskId = helpers.asString(parsed.parent_task_id)?.trim();
    const taskId = helpers.asString(parsed.id)?.trim();

    if (title) {
      draft.title = title;
      push("title_signal", {
        title,
        title_source: context.source.platform === "roo_code" ? "roo_code_task" : "cline_task",
      });
    }
    if (cwd) {
      draft.working_directory = cwd;
      push("workspace_signal", { path: cwd });
    }
    if (model) {
      draft.model = model;
      push("model_signal", { model, ...(mode ? { mode } : {}) });
    }
    push("session_meta", parsed);

    if (context.source.platform === "roo_code" && parentTaskId && parentTaskId !== taskId) {
      push("session_relation", {
        parent_uuid: parentTaskId,
        child_session_id: taskId,
        is_sidechain: true,
        relation_source: "roo_code_parent_task",
        ...(mode ? { agent_id: mode } : {}),
      });
    }
    return { fragments, lossAudits };
  }

  if (kind === "model_signal") {
    const model = helpers.asString(parsed.model)?.trim();
    const provider = helpers.asString(parsed.provider)?.trim();
    const mode = helpers.asString(parsed.mode)?.trim();
    if (model) {
      draft.model = model;
    }
    if (model || provider) {
      push("model_signal", {
        ...(model ? { model } : {}),
        ...(provider ? { provider } : {}),
        ...(mode ? { mode } : {}),
      });
    }
    return { fragments, lossAudits };
  }

  if (kind === "user_text") {
    const text = helpers.asString(parsed.text);
    if (text?.trim()) {
      push("text", {
        actor_kind: "user",
        origin_kind: "user_authored",
        text,
        display_policy: "show",
        ...(helpers.asString(parsed.source_event_type)
          ? { source_event_type: helpers.asString(parsed.source_event_type) }
          : {}),
      });
    }
    return { fragments, lossAudits };
  }

  if (kind === "assistant_text") {
    const reasoning = helpers.asString(parsed.reasoning);
    if (reasoning?.trim()) {
      push("text", {
        actor_kind: "assistant",
        origin_kind: "assistant_authored",
        text: reasoning,
        display_policy: "collapse",
        source_content_type: "reasoning",
      });
    }
    const text = helpers.asString(parsed.text);
    if (text?.trim()) {
      push("text", {
        actor_kind: "assistant",
        origin_kind: "assistant_authored",
        text,
        display_policy: "show",
        ...(helpers.asString(parsed.source_event_type)
          ? { source_event_type: helpers.asString(parsed.source_event_type) }
          : {}),
      });
    }
    return { fragments, lossAudits };
  }

  if (kind === "reasoning") {
    const text = helpers.asString(parsed.text);
    if (text?.trim()) {
      push("text", {
        actor_kind: "assistant",
        origin_kind: "assistant_authored",
        text,
        display_policy: "collapse",
        source_content_type: "reasoning",
      });
    }
    return { fragments, lossAudits };
  }

  if (kind === "system_context") {
    const text = helpers.asString(parsed.text);
    if (text?.trim()) {
      push("text", {
        actor_kind: "system",
        origin_kind: "source_instruction",
        text,
        display_policy: "collapse",
        ...(helpers.asString(parsed.source_event_type)
          ? { source_event_type: helpers.asString(parsed.source_event_type) }
          : {}),
      });
    }
    return { fragments, lossAudits };
  }

  if (kind === "compaction") {
    const summary = helpers.asString(parsed.summary);
    if (summary?.trim()) {
      push("text", {
        actor_kind: "system",
        origin_kind: "source_instruction",
        display_policy: "collapse",
        synthetic: true,
        signal_kind: "compact_boundary",
        source_event_type: "context_compacted",
        text: summary,
      });
    }
    const cost = helpers.asNumber(parsed.cost);
    if (cost !== undefined && cost > 0) {
      const model = helpers.asString(parsed.model) ?? draft.model;
      const usage: TokenUsageLike = {
        reported_cost_usd: cost,
        ...(model ? { model } : {}),
      };
      fragments.push(
        helpers.createTokenUsageFragment(context, record, fragments.length, timeKey, usage, undefined, {
          scope: "call",
          independent_usage_event_id: record.id,
          source_event_type: "roo_code_condense_context",
          call_kind: "condense_context",
        }),
      );
    }
    return { fragments, lossAudits };
  }

  if (kind === "tool_call") {
    push("tool_call", {
      call_id: helpers.asString(parsed.call_id),
      tool_name: helpers.asString(parsed.tool_name) ?? "tool",
      input: helpers.isObject(parsed.input) ? parsed.input : {},
      source_event_type: `${context.source.platform}_tool_call`,
    });
    return { fragments, lossAudits };
  }

  if (kind === "tool_result") {
    push("tool_result", {
      ...(helpers.asString(parsed.call_id) ? { call_id: helpers.asString(parsed.call_id) } : {}),
      ...(helpers.asString(parsed.tool_name) ? { tool_name: helpers.asString(parsed.tool_name) } : {}),
      output: helpers.asString(parsed.output) ?? "",
      ...(typeof parsed.is_error === "boolean" ? { is_error: parsed.is_error } : {}),
      source_event_type: `${context.source.platform}_tool_result`,
    });
    return { fragments, lossAudits };
  }

  if (kind === "usage") {
    const rawUsage = helpers.isObject(parsed.usage) ? (parsed.usage as TokenUsageLike) : undefined;
    if (rawUsage) {
      const model = helpers.asString(parsed.model) ?? rawUsage.model ?? draft.model;
      const provider = helpers.asString(parsed.provider);
      const usage: TokenUsageLike = { ...rawUsage, ...(model ? { model } : {}) };
      fragments.push(
        helpers.createTokenUsageFragment(context, record, fragments.length, timeKey, usage, undefined, {
          scope: "call",
          independent_usage_event_id: record.id,
          source_event_type: `${context.source.platform}_${helpers.asString(parsed.call_kind) ?? "api_req"}`,
          call_kind: helpers.asString(parsed.call_kind) ?? "api_req_started",
          ...(provider ? { billing_provider: provider } : {}),
        }),
      );
    }
    return { fragments, lossAudits };
  }

  push("unknown", parsed);
  lossAudits.push(
    helpers.createRecordLossAudit(
      context,
      record,
      "unknown_fragment",
      `Unrecognized ${context.source.platform} UI event (${helpers.asString(parsed.type) ?? kind}:${helpers.asString(parsed.say) ?? helpers.asString(parsed.ask) ?? "unknown"})`,
      {
        diagnosticCode: "cline_family_unknown_ui_event",
        severity: "warning",
      },
    ),
  );
  return { fragments, lossAudits };
}
