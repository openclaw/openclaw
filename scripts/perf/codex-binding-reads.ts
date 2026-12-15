import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getHeapStatistics, serialize } from "node:v8";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type {
  PluginStateReadCommand,
  PluginStateReadResult,
} from "../../src/plugin-state/plugin-state-worker-contract.js";

const namespace = "app-server-thread-bindings";
const rowCount = 10_646;
const jsonBytes = 280_500_000;
const marker = '{"version":1,"state":"active","binding":{"threadId":"synthetic-binding-';
const scope = { pluginId: "codex", namespace };
const target = `synthetic-binding-${rowCount - 1}`;
const tsx = new URL("../tsx.mjs", import.meta.url).href;

if (isMainThread) {
  const mode = process.argv[2];
  assert.ok(
    mode === "owner" || mode === "entries" || mode === "guard",
    "Pass owner, entries, or guard",
  );
  const directory = mkdtempSync(path.join(os.tmpdir(), "codex-binding-read-"));
  const {
    openOpenClawStateDatabase,
    closeOpenClawStateDatabaseAsync,
    runOpenClawStateWriteTransaction,
  } = await import("../../src/state/openclaw-state-db.js");
  const env = { ...process.env, OPENCLAW_STATE_DIR: directory };
  let worker: Worker | undefined;
  try {
    const { db, path: databasePath } = openOpenClawStateDatabase({ env });
    const insert = db.prepare(
      "INSERT INTO plugin_state_entries(plugin_id, namespace, entry_key, value_json, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    const details = Array.from({ length: 380 }, (_, index) => ({
      task: index,
      control: { done: true, owner: "synthetic", turn: index },
    }));
    let seeded = 0;
    runOpenClawStateWriteTransaction(
      () => {
        for (let index = 0; index < rowCount; index++) {
          const row = {
            version: 1,
            state: "active",
            binding: {
              threadId: `synthetic-binding-${index}`,
              cwd: "/synthetic",
              agentWorkspaceDeveloperInstructions: "",
            },
            nativeSubagentSubmissions: { details },
          };
          const bytes =
            Math.floor((jsonBytes - 30_000) / (rowCount - 1)) +
            (index < (jsonBytes - 30_000) % (rowCount - 1) ? 1 : 0);
          row.binding.agentWorkspaceDeveloperInstructions = "x".repeat(
            (index === rowCount - 1 ? 30_000 : bytes) - JSON.stringify(row).length,
          );
          const json = JSON.stringify(row);
          seeded += Buffer.byteLength(json);
          insert.run("codex", namespace, `session:main:synthetic-${index}`, json, index);
        }
      },
      { env },
    );
    assert.equal(seeded, jsonBytes);
    await closeOpenClawStateDatabaseAsync();
    const counters = new Int32Array(new SharedArrayBuffer(8));
    let bytes = 0;
    const execute = async (command: PluginStateReadCommand) => {
      const current = (worker ??= new Worker(new URL(import.meta.url), {
        execArgv: ["--import", tsx],
        resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 16 },
        workerData: { databasePath, counters },
      }));
      const reply = await new Promise<PluginStateReadResult>((resolve, reject) => {
        current.once("error", reject);
        current.once("message", (value: PluginStateReadResult) => {
          current.off("error", reject);
          resolve(value);
        });
        current.postMessage(command, []);
      });
      bytes += serialize(reply).byteLength;
      if (!reply.result.ok) {
        throw Object.assign(new Error(reply.result.error.message), {
          code: reply.result.error.code,
        });
      }
      return reply;
    };
    for (const query of mode === "owner" ? [target, "missing", target] : [target]) {
      Atomics.store(counters, 0, 0);
      Atomics.store(counters, 1, 0);
      bytes = 0;
      const started = performance.now();
      let error: unknown;
      try {
        const reply = await execute(
          mode === "owner"
            ? {
                type: "pluginState.entriesInKeyRange",
                input: {
                  ...scope,
                  keyStartInclusive: "conversation:",
                  keyEndExclusive: "session;",
                  limit: 2,
                  valueFilter: { path: "$.binding.threadId", equals: query },
                },
              }
            : { type: "pluginState.entries", input: scope },
        );
        assert.ok(reply.result.ok);
        assert.ok(Array.isArray(reply.result.value));
        assert.equal(
          reply.result.value.length,
          mode === "owner" ? (query === target ? 1 : 0) : rowCount,
        );
      } catch (cause) {
        error = cause;
      }
      console.log(
        JSON.stringify({
          mode,
          query,
          rows: rowCount,
          jsonBytes,
          ms: Math.round(performance.now() - started),
          decoded: Atomics.load(counters, 0),
          peakHeapBytes: Atomics.load(counters, 1),
          bytes,
          error:
            error instanceof Error
              ? { code: Reflect.get(error, "code"), message: error.message }
              : error,
        }),
      );
      if (error instanceof Error && Reflect.get(error, "code") === "ERR_WORKER_OUT_OF_MEMORY") {
        worker = undefined;
        if (mode !== "entries") {
          throw error;
        }
        break;
      }
      if (mode === "guard") {
        assert.ok(error instanceof Error, "Expected the oversized enumeration to be rejected");
        assert.equal(Reflect.get(error, "code"), "PLUGIN_STATE_LIMIT_EXCEEDED");
        const reply = await execute({
          type: "pluginState.lookup",
          input: { ...scope, key: `session:main:synthetic-${rowCount - 1}` },
        });
        assert.ok(reply.type === "pluginState.lookup" && reply.result.ok && reply.result.value);
      } else if (error !== undefined) {
        throw error instanceof Error ? error : new Error("Binding read failed", { cause: error });
      }
    }
  } finally {
    await worker?.terminate();
    await closeOpenClawStateDatabaseAsync();
    rmSync(directory, { recursive: true, force: true });
  }
} else {
  assert.ok(parentPort);
  const { databasePath, counters } = workerData as { databasePath: string; counters: Int32Array };
  const { readPluginStateCommand } = await import("../../src/plugin-state/plugin-state.worker.js");
  const { withEngineStoreAdmission } =
    await import("../../src/infra/database-engine/admission-scope.js");
  const db = new DatabaseSync(databasePath, { readOnly: true });
  const parse = JSON.parse;
  const measure = () =>
    Atomics.store(
      counters,
      1,
      Math.max(Atomics.load(counters, 1), getHeapStatistics().used_heap_size),
    );
  JSON.parse = (json: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    const result: unknown = parse(json, reviver);
    if (typeof json === "string" && json.startsWith(marker)) {
      if (Atomics.add(counters, 0, 1) % 16 === 0) {
        measure();
      }
    }
    return result;
  };
  const port = parentPort;
  port.on("message", (command: PluginStateReadCommand) => {
    const result = withEngineStoreAdmission(() =>
      readPluginStateCommand({ db, path: databasePath }, command),
    );
    measure();
    port.postMessage(result);
    measure();
  });
}
