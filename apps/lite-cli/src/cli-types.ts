/**
 * Role: Shared CLI types, schema constants, `UsageError`, process I/O defaults,
 * stdin reading, and filesystem missing-path predicate.
 * Out of scope: Argument parsing, command execution, and terminal rendering.
 */
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  QueryValidationError,
  type LiveHistorySnapshot,
  type ScanLiteHistoryOptions,
} from "@cchistory/live-runtime";
import { CANONICAL_JSON_SCHEMA } from "./json-v2.js";

export const EXPORT_SCHEMA = "cchistory-lite-export/v1";
export const JSON_SCHEMA = CANONICAL_JSON_SCHEMA;

// From apps/lite-cli/dist/*.js, ../../.. is the package root in both the
// workspace layout and the shipped artifact layout (docs/ and skills/ are
// copied into the artifact root).
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface LiteCliIo {
  cwd: string;
  homeDir?: string;
  hostname?: string;
  stdout: (value: string) => void;
  stderr: (value: string) => void;
  isTTY: boolean;
  stdinIsTTY?: boolean;
  stdin?: NodeJS.ReadableStream;
  spawnTui?: (args: string[]) => Promise<number>;
  scan?: (options: ScanLiteHistoryOptions) => Promise<LiveHistorySnapshot>;
  readStdin?: () => Promise<string>;
  readLine?: () => Promise<string | null>;
  now?: () => number;
  columns?: number;
}

export interface ParsedArgs {
  command: string;
  positionals: string[];
  values: Map<string, string[]>;
  booleans: Set<string>;
}

export class UsageError extends Error {
  readonly code: string;
  structuredOutput = false;

  constructor(message: string, code = "invalid_usage") {
    super(message);
    this.code = code;
  }
}

export function defaultIo(): LiteCliIo {
  return {
    cwd: process.cwd(),
    homeDir: os.homedir(),
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value),
    readStdin: readProcessStdin,
    isTTY: Boolean(process.stdout.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdin: process.stdin,
    now: Date.now,
    columns: process.stdout.columns ?? 100,
  };
}

export async function readProcessStdin(maxBytes = Infinity): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) throw new QueryValidationError("Query input exceeds 1 MiB.", "budget");
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function isMissingPathError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR"),
  );
}
