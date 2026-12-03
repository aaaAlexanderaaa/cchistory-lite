/** Read the two native Pi settings that can relocate JSONL transcripts. */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { stripJsonc } from "../../inventory/startup/shared.js";

export function configuredPiSessionDirs(agent: string, home: string, sessionOverride?: string): string[] {
  const directory = (filename: string, field: string): string | undefined => {
    let fd: number | undefined;
    try {
      fd = openSync(path.join(agent, filename), "r");
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 1_048_576) return undefined;
      const bytes = Buffer.alloc(stat.size);
      const read = readSync(fd, bytes);
      const value = JSON.parse(stripJsonc(bytes.toString("utf8", 0, read)))?.[field];
      return typeof value === "string" ? value : undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  };
  const candidates = [sessionOverride || directory("settings.json", "sessionDir"),
    directory("extensions/subagent/config.json", "defaultSessionDir")];
  return candidates.flatMap(raw => {
    if (!raw) return [];
    const expanded = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
    return path.isAbsolute(expanded) ? [path.normalize(expanded)] : [];
  });
}
