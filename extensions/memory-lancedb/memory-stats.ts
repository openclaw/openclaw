import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
  runUtf8CommandWithTimeout,
} from "openclaw/plugin-sdk/process-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { resolveUserPath } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveDefaultDbPath, resolveEnvVars } from "./config.js";
import { resolveLocalTablePath } from "./lancedb-custody.js";
import {
  legacyMemorySchemaError,
  memoryAgentPredicate,
  MEMORY_TABLE_NAME,
} from "./lancedb-schema.js";
import { memoryStatsRuntimeEntrypoint } from "./memory-stats-entrypoint.js";

export type MemoryStatsSource = {
  dbPath: string;
  storageOptions?: Record<string, string>;
};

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
    dbPath = configured.startsWith("~")
      ? resolveUserPath(configured, params.env)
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

export async function readMemoryTable(
  source: MemoryStatsSource,
  agentId: string,
  page?: { cursor?: string; signal?: AbortSignal },
) {
  const operation = page ? "import" : "statistics";
  const moduleUrl = resolveRuntimeWorkerUrl(memoryStatsRuntimeEntrypoint);
  const directory = page
    ? await mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), "openclaw-memory-read-"))
    : undefined;
  try {
    const result = await runUtf8CommandWithTimeout(
      [process.execPath, ...resolveRuntimeWorkerArgv(moduleUrl)],
      {
        input: JSON.stringify({
          dbPath: source.dbPath,
          storageOptions: source.storageOptions,
          page: page ? { cursor: page.cursor, directory } : undefined,
          tableName: MEMORY_TABLE_NAME,
          predicate: memoryAgentPredicate(agentId),
        }),
        timeoutMs: 60_000,
        killProcessTree: true,
        requireProcessTreeExtinction: true,
        signal: page?.signal,
        maxOutputBytes: 64 * 1024,
      },
    );
    if (result.cleanup === "uncertain") {
      throw new Error(
        `memory-lancedb: ${operation} reader stopped responding; process cleanup could not be confirmed. Check the local process before retrying.`,
      );
    }
    if (result.termination === "timeout") {
      throw new Error(
        `memory-lancedb: ${operation} timed out after 60 seconds; the reader was stopped. Check database availability, then retry.`,
      );
    }
    if (result.code !== 0 || result.termination !== "exit") {
      throw new Error(
        `memory-lancedb: ${operation} reader failed (${result.termination}, exit ${result.code}). ${result.stderr.trim()}`,
      );
    }
    const reply = asOptionalRecord(JSON.parse(result.stdout));
    if (typeof reply?.error === "string") {
      throw new Error(`memory-lancedb: ${operation} failed: ${reply.error}`);
    }
    if (directory && reply && !reply.legacy) {
      const summary = asOptionalRecord(reply.page);
      if (
        !summary ||
        typeof summary.count !== "number" ||
        !Number.isSafeInteger(summary.count) ||
        summary.count < 0 ||
        typeof summary.hasMore !== "boolean"
      ) {
        throw new Error("Invalid saved memory page");
      }
      const metadata: unknown = summary.count
        ? JSON.parse(await readFile(path.join(directory, "page.json"), "utf8"))
        : [];
      if (!Array.isArray(metadata) || metadata.length !== summary.count) {
        throw new Error("Incomplete saved memory page");
      }
      for (const [index, value] of metadata.entries()) {
        const entry = asOptionalRecord(value);
        if (!entry) {
          throw new Error("Invalid saved memory metadata");
        }
        entry.text = await readFile(path.join(directory, String(index)), "utf8");
      }
      return { ...reply, page: { entries: metadata, hasMore: summary.hasMore } };
    }
    return reply;
  } finally {
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export async function readMemoryStats(source: MemoryStatsSource, agentId: string): Promise<number> {
  const reply = await readMemoryTable(source, agentId);
  if (reply?.legacy === true) {
    throw legacyMemorySchemaError();
  }
  if (typeof reply?.count !== "number" || !Number.isSafeInteger(reply.count) || reply.count < 0) {
    throw new Error("memory-lancedb: statistics reader returned an invalid count.");
  }
  return reply.count;
}
