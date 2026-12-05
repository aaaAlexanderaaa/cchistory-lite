/**
 * Role: Tool, shell command, MCP, browser, and subtask-result UI record emitters
 * plus silent UI lifecycle event allowlists for Cline and Roo Code `ui_messages.json`.
 * Out of scope: API usage accounting, user/assistant text extraction, and file I/O.
 */
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";
import { asString } from "../../core/type-guards.js";
import { parseClineApiReqPayload } from "./usage.js";

export const KNOWN_SILENT_SAY_TYPES = new Set([
  "api_req_finished",
  "api_req_retried",
  "api_req_retry_delayed",
  "api_req_rate_limit_wait",
  "api_req_deleted",
  "checkpoint_created",
  "checkpoint_saved",
  "error",
  "error_retry",
  "diff_error",
  "clineignore_error",
  "rooignore_error",
  "info",
  "hook_status",
  "hook",
  "hook_output_stream",
  "hook_output",
  "conditional_rules_applied",
  "cloud_provisioning",
  "shell_integration_warning",
  "shell_integration_warning_with_suggestion",
  "command_permission_denied",
  "load_mcp_documentation",
  "mcp_server_request_started",
  "mcp_notification",
  "subagent",
  "use_subagents",
  "task_progress",
  "generate_explanation",
  "codebase_search_result",
  "user_edit_todos",
  "too_many_tools_warning",
  "condense_context_error",
]);

export const KNOWN_SILENT_ASK_TYPES = new Set([
  "resume_task",
  "resume_completed_task",
  "api_req_failed",
  "mistake_limit_reached",
  "auto_approval_max_req_reached",
  "new_task",
  "condense",
  "summarize_task",
  "report_bug",
  "use_subagents",
]);

export interface UiToolTrackingState {
  lastCommandCallId?: string;
  lastMcpCallId?: string;
  lastBrowserCallId?: string;
  lastNewTaskCallId?: string;
  lastToolSignature?: string;
}

export function tryEmitUiToolOrResultRecord(input: {
  index: number;
  pointer: string;
  iso: string | undefined;
  msgType: string | undefined;
  say: string | undefined;
  ask: string | undefined;
  text: string | undefined;
  state: UiToolTrackingState;
  records: ExtractedSessionSeed["records"];
  trackIso: (iso: string | undefined, isRealConversation: boolean) => void;
}): boolean {
  const { index, pointer, iso, msgType, say, ask, text, state, records, trackIso } = input;

  if ((msgType === "say" && say === "tool") || (msgType === "ask" && ask === "tool")) {
    const parsedTool = parseClineApiReqPayload(text);
    const rawToolName = asString(parsedTool?.tool) ?? "tool";
    const toolName = rawToolName === "newTask" ? "new_task" : rawToolName;
    const toolInput = buildToolInputFromUiPayload(parsedTool, text);
    const signature = `${toolName}:${asString(parsedTool?.path) ?? ""}:${asString(parsedTool?.regex) ?? ""}`;
    if (msgType === "say" && signature === state.lastToolSignature) {
      state.lastToolSignature = undefined;
      return true;
    }
    state.lastToolSignature = msgType === "ask" ? signature : undefined;
    const callId = `cline-tool:${index}`;
    if (toolName === "new_task") {
      state.lastNewTaskCallId = callId;
    }
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({ kind: "tool_call", call_id: callId, tool_name: toolName, input: toolInput }),
    });
    return true;
  }

  if ((msgType === "ask" && ask === "command") || (msgType === "say" && say === "command")) {
    const callId = `cline-cmd:${index}`;
    state.lastCommandCallId = callId;
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "tool_call",
        call_id: callId,
        tool_name: "execute_command",
        input: { command: text ?? "" },
      }),
    });
    return true;
  }

  if ((msgType === "say" && say === "command_output") || (msgType === "ask" && ask === "command_output")) {
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "tool_result",
        ...(state.lastCommandCallId ? { call_id: state.lastCommandCallId } : {}),
        tool_name: "execute_command",
        output: text ?? "",
      }),
    });
    return true;
  }

  if ((msgType === "ask" && ask === "use_mcp_server") || (msgType === "say" && say === "use_mcp_server")) {
    const parsedMcp = parseClineApiReqPayload(text);
    const serverName = asString(parsedMcp?.serverName) ?? "mcp";
    const toolName = asString(parsedMcp?.toolName);
    const callId = `cline-mcp:${index}`;
    state.lastMcpCallId = callId;
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "tool_call",
        call_id: callId,
        tool_name: toolName ? `mcp:${serverName}/${toolName}` : `mcp:${serverName}`,
        input: parsedMcp ?? (text ? { raw: text } : {}),
      }),
    });
    return true;
  }

  if (msgType === "say" && say === "mcp_server_response") {
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "tool_result",
        ...(state.lastMcpCallId ? { call_id: state.lastMcpCallId } : {}),
        tool_name: "mcp",
        output: text ?? "",
      }),
    });
    return true;
  }

  if ((msgType === "ask" && ask === "browser_action_launch") || (msgType === "say" && say === "browser_action")) {
    const parsedBrowser = parseClineApiReqPayload(text);
    const callId = `cline-browser:${index}`;
    state.lastBrowserCallId = callId;
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "tool_call",
        call_id: callId,
        tool_name: "browser_action",
        input: parsedBrowser ?? (text ? { action: text } : {}),
      }),
    });
    return true;
  }

  if (msgType === "say" && say === "browser_action_result") {
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "tool_result",
        ...(state.lastBrowserCallId ? { call_id: state.lastBrowserCallId } : {}),
        tool_name: "browser_action",
        output: text ?? "",
      }),
    });
    return true;
  }

  if (msgType === "say" && say === "subtask_result") {
    trackIso(iso, false);
    records.push({
      pointer,
      observedAt: iso,
      rawJson: JSON.stringify({
        kind: "tool_result",
        ...(state.lastNewTaskCallId ? { call_id: state.lastNewTaskCallId } : {}),
        tool_name: "new_task",
        output: text ?? "",
      }),
    });
    return true;
  }

  return false;
}

function buildToolInputFromUiPayload(
  parsed: Record<string, unknown> | undefined,
  rawText: string | undefined,
): Record<string, unknown> {
  if (!parsed) {
    return rawText ? { raw: rawText } : {};
  }
  const input: Record<string, unknown> = {};
  for (const key of ["path", "regex", "filePattern", "mode", "content", "diff", "readLineStart", "readLineEnd", "todos"]) {
    const value = parsed[key];
    if (value !== undefined && value !== null && value !== "") {
      input[key] = value;
    }
  }
  return input;
}
