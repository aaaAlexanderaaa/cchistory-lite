/** Locate Daimon's embedded Kimi Code homes and resolve the model aliases recorded in their wires. */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import os from "node:os";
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
  const isHostHome = path.resolve(home) === path.resolve(os.homedir());
  const env = options.env ?? (isHostHome ? process.env : {});
  const platform = options.platform ?? process.platform;
  const rawXdg = env.XDG_CONFIG_HOME?.trim();
  const xdgConfig = rawXdg && path.isAbsolute(rawXdg) ? rawXdg : path.join(home, ".config");
  const appDataRoots = [
    ...(platform === "darwin" ? [path.join(home, "Library", "Application Support")] : []),
    ...(platform === "win32" ? [options.appDataDir ?? env.APPDATA ?? path.join(home, "AppData", "Roaming")] : []),
    xdgConfig,
  ];
  const shares: string[] = [];
  for (const appData of [...new Set(appDataRoots)]) {
    const desktop = path.join(appData, "kimi-desktop");
    const prefs = safeJsonParse(readConfig(path.join(desktop, "daimon-storage.json")));
    const moved = isObject(prefs) ? asString(prefs.shareDir) : undefined;
    if (moved && path.isAbsolute(moved)) shares.push(moved);
    shares.push(path.join(desktop, "daimon-share"));
  }
  shares.push(path.join(home, ".kimi"));
  return [...new Set(shares.map(share => path.join(share, "daimon", "runtime", "kimi-code", "home")))];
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
  const lookupModel = (alias: unknown): string | undefined => {
    if (typeof alias !== "string") return undefined;
    const table = models[alias];
    return isObject(table) ? asString(table.model) : undefined;
  };
  return records.map(record => {
    const raw = safeJsonParse(record.raw_json);
    if (!isObject(raw)) return record;
    if (raw.type === "usage.record") {
      const resolved = lookupModel(raw.model);
      return resolved ? { ...record, parsed_value: { ...raw, model: resolved } } : record;
    }
    if (raw.type === "config.update" || raw.type === "profile.bind" || raw.type === "metadata") {
      const resolved = lookupModel(raw.modelAlias) ?? lookupModel(raw.model);
      if (!resolved) return record;
      return {
        ...record,
        parsed_value: {
          ...raw,
          ...(typeof raw.modelAlias === "string" ? { modelAlias: resolved } : {}),
          model: resolved,
        },
      };
    }
    return record;
  });
}
