import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
  runUtf8CommandWithTimeout,
} from "openclaw/plugin-sdk/process-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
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

export async function readMemoryTable(
  source: MemoryStatsSource,
  agentId: string,
  page?: { cursor?: string; idFilter?: string; signal?: AbortSignal },
) {
  const operation = page ? "import" : "statistics";
  const moduleUrl = resolveRuntimeWorkerUrl(memoryStatsRuntimeEntrypoint);
  const result = await runUtf8CommandWithTimeout(
    [process.execPath, ...resolveRuntimeWorkerArgv(moduleUrl)],
    {
      input: JSON.stringify({
        dbPath: source.dbPath,
        storageOptions: source.storageOptions,
        page: page ? { cursor: page.cursor, idFilter: page.idFilter } : undefined,
        tableName: MEMORY_TABLE_NAME,
        predicate: memoryAgentPredicate(agentId),
      }),
      timeoutMs: 60_000,
      killProcessTree: true,
      requireProcessTreeExtinction: true,
      signal: page?.signal,
      maxOutputBytes: (page ? 256 : 64) * 1024,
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
  if (reply?.legacy === true) {
    throw legacyMemorySchemaError();
  }
  if (typeof reply?.error === "string") {
    throw new Error(`memory-lancedb: ${operation} failed: ${reply.error}`);
  }
  return reply;
}

export async function readMemoryStats(source: MemoryStatsSource, agentId: string): Promise<number> {
  const reply = await readMemoryTable(source, agentId);
  if (typeof reply?.count !== "number" || !Number.isSafeInteger(reply.count) || reply.count < 0) {
    throw new Error("memory-lancedb: statistics reader returned an invalid count.");
  }
  return reply.count;
}
