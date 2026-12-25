/** Masked conversation text only; never raw/tool/system bodies. */
export type ConversationEvidenceRole = "user" | "assistant" | "delegated_instruction";

export interface ConversationEvidence {
  message_id: string;
  session_id: string;
  /** Null for an assistant or delegated instruction message with no canonical user turn (for example delegated work). */
  turn_id: string | null;
  role: ConversationEvidenceRole;
  created_at: string;
  text: string;
}

/** Compact masked tool summary for turn-less sessions (for example delegated subagents). */
export interface SessionToolCallSummary {
  session_id: string;
  id: string;
  tool_name: string;
  status: "pending" | "running" | "success" | "error";
  duration_ms?: number;
  input_summary: string;
  output_bytes?: number;
  error_message?: string;
  created_at: string;
}

export interface EvidenceReadOptions {
  max_chars?: number;
  limit?: number;
  cursor?: string;
  /** Opaque search hit; use instead of a continuation cursor. */
  anchor?: string;
}

export interface ReadStatus {
  status: "no_known_gaps" | "partial" | "unverified";
  reasons: string[];
  source_error_count: number;
  loss_warning_count: number;
  unknown_directory_sessions: number;
  projection_issue_count: number;
}
