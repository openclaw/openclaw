import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Connection, Table } from "@lancedb/lancedb";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveDefaultDbPath, resolveEnvVars } from "./config.js";
import { acquireMemoryTableUsage, resolveLocalTablePath } from "./lancedb-custody.js";
import { MEMORY_TABLE_NAME } from "./lancedb-schema.js";

function resolveHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || os.homedir();
}

function resolveConfiguredDbPath(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  pluginRoot: string,
  stateDir: string,
): string {
  const pluginConfig = asOptionalRecord(config.plugins?.entries?.["memory-lancedb"]?.config);
  const configured = typeof pluginConfig?.dbPath === "string" ? pluginConfig.dbPath.trim() : "";
  if (!configured) {
    return resolveDefaultDbPath(stateDir);
  }
  if (configured.includes("://")) {
    return configured;
  }
  if (configured.startsWith("~")) {
    return path.resolve(configured.replace(/^~(?=$|[\\/])/, () => resolveHome(env)));
  }
  // Plugin runtime api.resolvePath() anchors relative paths at this same root.
  return path.resolve(pluginRoot, configured);
}

function resolveStorageOptions(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  const pluginConfig = asOptionalRecord(config.plugins?.entries?.["memory-lancedb"]?.config);
  const rawOptions = asOptionalRecord(pluginConfig?.storageOptions);
  if (!rawOptions) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(rawOptions).map(([key, value]) => {
      if (typeof value !== "string") {
        throw new Error(`memory-lancedb storageOptions.${key} must be a string`);
      }
      return [key, resolveEnvVars(value, env)];
    }),
  );
}

export async function withMemoryTable<T>(
  params: {
    config: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    pluginRoot: string;
    stateDir: string;
    /** Migrations hold a usage lease. Readers can inspect existing rows without writing
     * to the table directory because local compaction preserves version history. */
    custody?: true;
  },
  run: (opened: { table: Table | null; dbPath: string }) => Promise<T>,
): Promise<T> {
  const dbPath = resolveConfiguredDbPath(
    params.config,
    params.env,
    params.pluginRoot,
    params.stateDir,
  );
  const localPath = resolveLocalTablePath(dbPath);
  if (localPath !== null && !fs.existsSync(localPath)) {
    return await run({ table: null, dbPath });
  }
  const usage = params.custody ? await acquireMemoryTableUsage(dbPath) : null;
  let connection: Connection | undefined;
  let table: Table | null = null;
  try {
    const lancedb = await import("@lancedb/lancedb");
    const storageOptions = resolveStorageOptions(params.config, params.env);
    connection = await lancedb.connect(dbPath, storageOptions ? { storageOptions } : {});
    table = (await connection.tableNames()).includes(MEMORY_TABLE_NAME)
      ? await connection.openTable(MEMORY_TABLE_NAME)
      : null;
    return await run({ table, dbPath });
  } finally {
    table?.close();
    connection?.close();
    await usage?.release();
  }
}
