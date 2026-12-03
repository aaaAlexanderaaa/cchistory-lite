/** Locate Daimon's embedded Kimi Code homes and resolve the model aliases recorded in their wires. */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import type { RawRecord } from "@cchistory/domain";
import { DEFAULT_MAX_CONFIG_FILE_BYTES } from "../../inventory/config-io.js";
import { parseToml } from "../../inventory/toml.js";
import { asString, isObject, safeJsonParse } from "../../core/type-guards.js";
import type { DefaultSourceResolutionOptions } from "../types.js";

function readConfig(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > DEFAULT_MAX_CONFIG_FILE_BYTES) return undefined;
    const bytes = Buffer.alloc(stat.size);
    return bytes.toString("utf8", 0, readSync(fd, bytes));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function kimiWorkHomes(options: DefaultSourceResolutionOptions): string[] {
  const home = options.homeDir;
  if (!home) return [];
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const appData = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : platform === "win32" ? options.appDataDir ?? env.APPDATA ?? path.join(home, "AppData", "Roaming")
    : env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  const desktop = path.join(appData, "kimi-desktop");
  const prefs = safeJsonParse(readConfig(path.join(desktop, "daimon-storage.json")));
  const moved = isObject(prefs) ? asString(prefs.shareDir) : undefined;
  const shares = [path.join(desktop, "daimon-share"), path.join(home, ".kimi")];
  if (moved && path.isAbsolute(moved)) shares.unshift(moved);
  return shares.map(share => path.join(share, "daimon", "runtime", "kimi-code", "home"));
}

export function resolveKimiWorkModels(records: RawRecord[], sessionDir: string | undefined): RawRecord[] {
  if (!sessionDir) return records;
  const runtime = path.resolve(sessionDir, "../../../..");
  if (!runtime.endsWith(path.join("daimon", "runtime", "kimi-code"))) return records;
  const config = readConfig(path.join(runtime, "config.toml"));
  if (!config) return records;
  let models: unknown;
  try {
    models = parseToml(config).models;
  } catch {
    return records;
  }
  if (!isObject(models)) return records;
  return records.map(record => {
    if (!record.raw_json.includes('"usage.record"')) return record;
    const raw = safeJsonParse(record.raw_json);
    if (!isObject(raw) || raw.type !== "usage.record" || typeof raw.model !== "string") return record;
    const table = models[raw.model];
    const model = isObject(table) ? asString(table.model) : undefined;
    return model ? { ...record, parsed_value: { ...raw, model } } : record;
  });
}
