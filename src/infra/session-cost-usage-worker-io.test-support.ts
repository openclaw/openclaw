import fs from "node:fs/promises";
import path from "node:path";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { sqliteWorkerPreloadEnv } from "./sqlite-worker-preload.test-support.js";

export async function withUsageWorkerPreload(
  root: string,
  preload: string,
  operation: () => Promise<void>,
) {
  await closeOpenClawAgentDatabasesAsync();
  await closeStateDatabaseForTest();
  await withEnvAsync({ OPENCLAW_STATE_DIR: root, ...sqliteWorkerPreloadEnv(preload) }, async () => {
    setRuntimeConfigSnapshot({});
    try {
      await operation();
    } finally {
      await closeOpenClawAgentDatabasesAsync();
      await closeStateDatabaseForTest();
      clearRuntimeConfigSnapshot();
    }
  });
}

export async function observeUsageWorkerReads(root: string, sessionFiles: string[]) {
  const preload = path.join(root, "observe-usage-reads.cjs");
  const log = path.join(root, "usage-reads.jsonl");
  await fs.writeFile(log, "");
  await fs.writeFile(
    preload,
    `const fs = require("node:fs");
const { isMainThread } = require("node:worker_threads");
if (!isMainThread) {
  const transcripts = new Set(${JSON.stringify(sessionFiles)});
  const record = (entry) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
  for (const [owner, method] of [
    [fs, "createReadStream"], [fs, "open"], [fs, "openSync"],
    [fs, "readFile"], [fs, "readFileSync"],
    [fs.promises, "open"], [fs.promises, "readFile"],
  ]) {
    const original = owner[method];
    owner[method] = function(file, ...args) {
      if (transcripts.has(String(file))) {
        record({ kind: "transcript", method, start: args[0]?.start ?? 0 });
      }
      return Reflect.apply(original, this, [file, ...args]);
    };
  }
  const { DatabaseSync } = require("node:sqlite");
  const zlib = require("node:zlib");
  const decompress = zlib.zstdDecompressSync;
  if (decompress) {
    zlib.zstdDecompressSync = function(data, options) {
      record({ kind: "decompress", outputLimit: options?.maxOutputLength ?? 0 });
      return Reflect.apply(decompress, this, [data, options]);
    };
  }
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function(sql) {
    const thisDatabase = this;
    const statement = Reflect.apply(prepare, this, [sql]);
    const summary = sql.includes('as "event_bytes"') && sql.includes('as "lastSeq"');
    const stats = summary || /^select\\b(?:(?!\\bfrom\\b)[\\s\\S])*\\bfrom\\s+["\\x60]?transcript_events["\\x60]?/i.test(sql);
    const watermark = sql.includes('as "is_cold"') && sql.includes('"transcript_rewrite_watermarks"');
    const cache = /^select\\b.*\\bfrom\\s+["\\x60]?cache_entries["\\x60]?/is.test(sql);
    const archives = /^select "rollup_key", "rollup_updated_at"(?:, "rollup_facts")? from "session_usage_sources"/.test(sql) && !sql.includes("json_extract");
    if (stats || watermark || cache || archives) {
      for (const method of ["all", "get", "iterate"]) {
        const original = statement[method];
        statement[method] = function(...args) {
          const partitions = cache && args.includes("session-cost-usage-projection-v2");
          const rollup = cache && args.includes("session-cost-usage-rollup-v3");
          const quarters = cache && args.includes("session-cost-usage-quarters-v1");
          if (partitions) record({ kind: "partitions", plan: Reflect.apply(prepare, thisDatabase, ["EXPLAIN QUERY PLAN " + sql]).all(...args).map(row => row.detail) });
          if (rollup) record({ kind: "cache" });
          if (watermark) record({ kind: "hot-watermark" });
          if (stats) record({ kind: "transcript-stats", summary, bounded: /"seq" > /.test(sql) });
          if (archives) record({ kind: "archive-query" });
          if (!archives && !rollup && !partitions && !quarters) return Reflect.apply(original, this, args);
          const observeRow = (row) => {
            if (archives) {
              record({ kind: "archive-row", key: row.rollup_key });
              return;
            }
            if (quarters) {
              if (row.rollup_key !== undefined) record({ kind: "quarter-row", key: row.rollup_key });
              return;
            }
            record({
              kind: rollup ? "cache-row" : "partition-row", key: row.key,
              blobBytes: row.blob?.byteLength ?? 0,
              valueBytes: typeof row.value_json === "string"
                ? Buffer.byteLength(row.value_json)
                : ArrayBuffer.isView(row.value_json) ? row.value_json.byteLength : 0,
            });
          };
          const result = Reflect.apply(original, this, args);
          if (method === "iterate") {
            return (function* () {
              for (const row of result) {
                observeRow(row);
                yield row;
              }
            })();
          }
          for (const row of method === "all" ? result : result ? [result] : []) observeRow(row);
          return result;
        };
      }
    }
    return statement;
  };
  require("node:module").syncBuiltinESMExports();
}
`,
  );
  return {
    run: (operation: () => Promise<void>) => withUsageWorkerPreload(root, preload, operation),
    clear: () => fs.writeFile(log, ""),
    read: async () =>
      (await fs.readFile(log, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as
              | { kind: "transcript-stats"; summary: boolean; bounded: boolean }
              | { kind: "hot-watermark" | "cache" | "archive-query" }
              | { kind: "partitions"; plan: string[] }
              | { kind: "quarter-row" | "archive-row"; key: string }
              | { kind: "decompress"; outputLimit: number }
              | {
                  kind: "cache-row" | "partition-row";
                  key: string;
                  valueBytes: number;
                  blobBytes: number;
                }
              | { kind: "transcript"; method: string; start: number },
        ),
  };
}
