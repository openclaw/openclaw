import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveDefaultDbPath, resolveEnvVars } from "./config.js";
import { resolveLocalTablePath } from "./lancedb-custody.js";

/** Resolve the retained table the plugin would open, without starting the memory provider. */
export function resolveExistingMemorySource(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  pluginRoot: string;
  stateDir: string;
}) {
  const entry = asOptionalRecord(params.config.plugins?.entries?.["memory-lancedb"]?.config);
  const configured = typeof entry?.dbPath === "string" ? entry.dbPath.trim() : "";
  let dbPath = configured;
  if (!configured) {
    dbPath = resolveDefaultDbPath(params.stateDir);
  } else if (!configured.includes("://")) {
    // Relative paths have the same anchor as the plugin runtime's api.resolvePath().
    dbPath = configured.startsWith("~")
      ? path.resolve(
          configured.replace(/^~(?=$|[\\/])/, () => params.env.HOME?.trim() || os.homedir()),
        )
      : path.resolve(params.pluginRoot, configured);
  }
  const local = resolveLocalTablePath(dbPath);
  if (local !== null && !existsSync(local)) {
    return { dbPath, exists: false as const };
  }
  const options = asOptionalRecord(entry?.storageOptions);
  const storageOptions = options
    ? Object.fromEntries(
        Object.entries(options).map(([key, value]) => {
          if (typeof value !== "string") {
            throw new Error(`memory-lancedb storageOptions.${key} must be a string`);
          }
          return [key, resolveEnvVars(value, params.env)];
        }),
      )
    : undefined;
  return { dbPath, exists: true as const, storageOptions };
}
