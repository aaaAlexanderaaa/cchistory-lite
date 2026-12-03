// Identify isolated native agy homes created by T3 Code and Cindy.
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { DefaultSourceResolutionOptions } from "../types.js";

const T3_STORE = /^(.*?\/(?:userdata|dev)\/providers\/antigravity\/[^/]+\/antigravity-acp)(?:\/|$)/u;
const CINDY_STORE = /^(.*?\/(?:Cindy|CindyGlobal)\/owners\/[^/]+\/plugin-engine-accounts\/_root__cindy-antigravity-acp\/agy\/[^/]+\/\.gemini\/antigravity-cli)(?:\/|$)/u;

export function hostedAntigravityStore(filePath: string): string | undefined {
  const normalized = filePath.replace(/\\/gu, "/");
  return normalized.match(T3_STORE)?.[1] ?? normalized.match(CINDY_STORE)?.[1];
}

export function hostedAntigravityHome(filePath: string): string | undefined {
  const store = hostedAntigravityStore(filePath);
  return store?.match(/^(.*?)\/(?:\.t3\/(?:userdata|dev)|\.config\/(?:Cindy|CindyGlobal)|Library\/Application Support\/(?:Cindy|CindyGlobal)|AppData\/Roaming\/(?:Cindy|CindyGlobal))\//u)?.[1];
}

export function antigravityNativeId(filePath: string, rawId: string): string {
  const store = hostedAntigravityStore(filePath);
  if (store) {
    // Independent accounts may contain the same cascade UUID.
    const normalized = process.platform === "win32" ? store.toLowerCase() : store;
    const key = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
    return `profile-${key}-${rawId}`;
  }
  return filePath.replace(/\\/gu, "/").includes("/.gemini/antigravity-insiders/") ? `insiders-${rawId}` : rawId;
}

function directories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => path.join(dir, entry.name)).sort();
  } catch { return []; }
}

export function listHostedAntigravityStores(home: string, options: DefaultSourceResolutionOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const t3Home = env.T3CODE_HOME?.replace(/^~(?=\/|$)/u, home) || path.join(home, ".t3");
  const config = platform === "darwin" ? path.join(home, "Library", "Application Support") :
    platform === "win32" ? options.appDataDir ?? env.APPDATA ?? path.join(home, "AppData", "Roaming") :
    env.XDG_CONFIG_HOME || path.join(home, ".config");
  const stores = ["userdata", "dev"].flatMap(state =>
    directories(path.join(t3Home, state, "providers", "antigravity")).map(profile => path.join(profile, "antigravity-acp")));
  for (const name of ["Cindy", "CindyGlobal"]) {
    for (const owner of directories(path.join(config, name, "owners"))) {
      const accounts = directories(path.join(owner, "plugin-engine-accounts", "_root__cindy-antigravity-acp", "agy"));
      stores.push(...accounts.map(account => path.join(account, ".gemini", "antigravity-cli")));
    }
  }
  const exists = options.pathExists ?? existsSync;
  return stores.filter(store => exists(path.join(store, "brain")) || exists(path.join(store, "conversations")));
}
