// Role: Validate a bounded search-to-read position using masked evidence, not positional turn IDs.
import { createHash } from "node:crypto";
import type { ConversationEvidence } from "@cchistory/domain";

export class EvidenceAnchorError extends Error {
  readonly code = "invalid_evidence_anchor";
  constructor() { super("The evidence anchor is stale, ambiguous or outside this target. Repeat the search."); }
}

export function validateAnchor(value: string): void {
  if (typeof value !== "string" || !/^a1\.[a-f0-9]{16}\.[a-f0-9]{64}\.[0-9]{1,10}$/u.test(value)) {
    throw new EvidenceAnchorError();
  }
}

export function boundary(text: string, offset: number): number {
  return offset > 0 && offset < text.length && /[\uD800-\uDBFF]/u.test(text[offset - 1]!)
    && /[\uDC00-\uDFFF]/u.test(text[offset]!) ? offset - 1 : offset;
}

function metadata(message: ConversationEvidence): string {
  return JSON.stringify([message.session_id, message.role, message.created_at, message.text.length]);
}

function hint(message: ConversationEvidence): string {
  return createHash("sha256").update(metadata(message)).digest("hex").slice(0, 16);
}

function fingerprint(message: ConversationEvidence): string {
  const hash = createHash("sha256").update("lite-masked-hit/v1").update(metadata(message));
  for (let offset = 0; offset < message.text.length; offset += 16_384) {
    hash.update(Buffer.from(message.text.slice(offset, offset + 16_384), "utf16le"));
  }
  return hash.digest("hex");
}

/** A location hint narrows hashing work; equality always requires the full fingerprint. */
export function locateAnchor(messages: readonly ConversationEvidence[], anchor: string) {
  const [, expectedHint, expectedFingerprint, rawStart] = anchor.split(".");
  const offset = Number(rawStart);
  let index = -1;
  for (const [i, message] of messages.entries()) {
    if (hint(message) !== expectedHint || fingerprint(message) !== expectedFingerprint) continue;
    if (index >= 0 || offset >= message.text.length || boundary(message.text, offset) !== offset) {
      throw new EvidenceAnchorError();
    }
    index = i;
  }
  if (index < 0) throw new EvidenceAnchorError();
  return { index, offset };
}

/** Lowercasing can expand Unicode (e.g. İ). Return original UTF-16 coordinates. */
function originalOffset(text: string, lower: string, position: number): number {
  if (text.length === lower.length || position <= 0) return Math.max(0, position);
  let original = 0, folded = 0;
  for (const point of text) {
    folded += point.toLowerCase().length;
    if (folded > position) break;
    original += point.length;
  }
  return original;
}

export function matchOffset(message: ConversationEvidence, firstTerm: string): number {
  const lower = message.text.toLowerCase();
  return originalOffset(message.text, lower, lower.indexOf(firstTerm));
}

export function excerpt(message: ConversationEvidence, firstTerm: string, remaining: number) {
  const lower = message.text.toLowerCase();
  const first = originalOffset(message.text, lower, lower.indexOf(firstTerm));
  const last = firstTerm ? originalOffset(message.text, lower, lower.lastIndexOf(firstTerm)) : first;
  const start = boundary(message.text, Math.max(0, first - 80));
  const end = boundary(message.text, Math.min(message.text.length, start + Math.min(400, remaining)));
  const prefix = "a1." + hint(message) + "." + fingerprint(message) + ".";
  return { start, end, text: message.text.slice(start, end), anchor: prefix + start,
    ...(last > first && last >= end ? { last_anchor: prefix + boundary(message.text, Math.max(0, last - 80)) } : {}) };
}
