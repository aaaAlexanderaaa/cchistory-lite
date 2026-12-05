/**
 * Role: Fallback record builder reading `api_conversation_history.json` directly
 * only when neither `ui_messages.json` nor `claude_messages.json` exists in a task directory.
 * Out of scope: Primary UI-message projection and companion metadata file I/O.
 */
import type { ExtractedSessionSeed } from "../../core/conversation-seeds.js";
import { asString, isObject } from "../../core/type-guards.js";
import { collectMessageTextBlocks, type ClineFamilyModelResolver } from "./metadata.js";
import type { ClineFamilyPlatform } from "./roots.js";
import { messageTimestampMs, timestampToIso } from "./ui-records.js";
import { normalizeClineApiHistoryMetrics } from "./usage.js";

export function buildRecordsFromApiHistoryFallback(
  platform: ClineFamilyPlatform,
  rawItems: readonly unknown[],
  modelResolver: ClineFamilyModelResolver,
  records: ExtractedSessionSeed["records"],
  onUserPrompt: (text: string) => void,
  trackIso: (iso: string | undefined, isRealConversation: boolean) => void,
): void {
  let apiCallOrdinal = 0;
  for (let index = 0; index < rawItems.length; index += 1) {
    const entry = rawItems[index];
    if (!isObject(entry)) continue;
    // Skip Roo Code entries superseded by condensation or truncation.
    if (entry.condenseParent || entry.truncationParent) continue;
    const role = asString(entry.role);
    const tsMs = messageTimestampMs(entry.ts);
    const iso = timestampToIso(tsMs, entry.ts);
    const pointer = `api:${index}`;

    if (entry.isSummary === true || entry.isTruncationMarker === true) {
      const summaryText = collectMessageTextBlocks(entry.content).join("\n").trim();
      if (summaryText) {
        records.push({
          pointer,
          observedAt: iso,
          rawJson: JSON.stringify({ kind: "compaction", event_type: "api_summary", summary: summaryText }),
        });
      }
      continue;
    }

    if (role === "user") {
      const items = Array.isArray(entry.content)
        ? entry.content
        : typeof entry.content === "string"
          ? [{ type: "text", text: entry.content }]
          : [];
      for (let blockIdx = 0; blockIdx < items.length; blockIdx += 1) {
        const block = items[blockIdx];
        if (!isObject(block)) continue;
        const blockType = asString(block.type);
        if (blockType === "tool_result") {
          records.push({
            pointer: `${pointer}:${blockIdx}`,
            observedAt: iso,
            rawJson: JSON.stringify({
              kind: "tool_result",
              call_id: asString(block.tool_use_id),
              output: collectMessageTextBlocks(block.content).join("\n"),
              ...(typeof block.is_error === "boolean" ? { is_error: block.is_error } : {}),
            }),
          });
          continue;
        }
        if (blockType === "text") {
          const text = asString(block.text) ?? "";
          const unwrapped = extractWrappedClineUserText(text);
          if (unwrapped) {
            onUserPrompt(unwrapped);
            trackIso(iso, true);
            records.push({
              pointer: `${pointer}:${blockIdx}`,
              observedAt: iso,
              rawJson: JSON.stringify({ kind: "user_text", text: unwrapped, source_event_type: "api_fallback_user" }),
            });
          } else if (text.trim() && !text.trim().startsWith("<environment_details>")) {
            records.push({
              pointer: `${pointer}:${blockIdx}`,
              observedAt: iso,
              rawJson: JSON.stringify({ kind: "system_context", text, source_event_type: "api_user_scaffold" }),
            });
          }
        }
      }
      continue;
    }

    if (role === "assistant") {
      const items = Array.isArray(entry.content)
        ? entry.content
        : typeof entry.content === "string"
          ? [{ type: "text", text: entry.content }]
          : [];
      for (let blockIdx = 0; blockIdx < items.length; blockIdx += 1) {
        const block = items[blockIdx];
        if (!isObject(block)) continue;
        const blockType = asString(block.type);
        if (blockType === "text") {
          const text = asString(block.text)?.trim();
          if (text) {
            trackIso(iso, true);
            records.push({
              pointer: `${pointer}:${blockIdx}`,
              observedAt: iso,
              rawJson: JSON.stringify({ kind: "assistant_text", text, source_event_type: "api_fallback_assistant" }),
            });
          }
        } else if (blockType === "thinking") {
          const thinking = asString(block.thinking)?.trim();
          if (thinking) {
            records.push({
              pointer: `${pointer}:${blockIdx}`,
              observedAt: iso,
              rawJson: JSON.stringify({ kind: "reasoning", text: thinking }),
            });
          }
        } else if (blockType === "tool_use") {
          records.push({
            pointer: `${pointer}:${blockIdx}`,
            observedAt: iso,
            rawJson: JSON.stringify({
              kind: "tool_call",
              call_id: asString(block.id) ?? `api-tool:${index}:${blockIdx}`,
              tool_name: asString(block.name) ?? "tool",
              input: isObject(block.input) ? block.input : {},
            }),
          });
        }
      }
      if (platform === "cline" && isObject(entry.metrics)) {
        const resolved = modelResolver.resolveAt({
          ts: tsMs,
          conversationHistoryIndex: index,
          apiCallOrdinal,
          messageModelInfo: entry.modelInfo,
        });
        apiCallOrdinal += 1;
        const usage = normalizeClineApiHistoryMetrics(entry.metrics, resolved.modelId);
        if (usage) {
          records.push({
            pointer: `${pointer}:usage`,
            observedAt: iso,
            rawJson: JSON.stringify({
              kind: "usage",
              call_kind: "api_history_metrics",
              usage,
              ...(resolved.modelId ? { model: resolved.modelId } : {}),
              ...(resolved.providerId ? { provider: resolved.providerId } : {}),
            }),
          });
        }
      }
    }
  }
}

function extractWrappedClineUserText(raw: string): string | undefined {
  for (const tag of ["task", "feedback", "answer"]) {
    const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(raw);
    const inner = match?.[1]?.trim();
    if (inner) return inner;
  }
  return undefined;
}
