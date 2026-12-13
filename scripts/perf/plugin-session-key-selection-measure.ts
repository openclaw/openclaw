/**
 * Offline benchmark of the SDK read phases of Discord thread reset and Codex archive.
 * Run with node --expose-gc --import ./scripts/tsx.mjs
 * scripts/perf/plugin-session-key-selection-measure.ts [--allocations].
 * A1/A2 list and filter the full store. B uses the public key-scoped reader.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { parseArgs } from "node:util";
import { serialize } from "node:v8";
import { writeSessionEntry } from "../../src/config/sessions/session-accessor.sqlite-entry-store.js";
import type { SessionEntryKeySelection } from "../../src/config/sessions/session-entry-key-selection.js";
import { readSessionEntrySummariesInWorker } from "../../src/config/sessions/session-entry-read-runtime.js";
import {
  listSessionEntriesAsync,
  listSessionEntriesByKeyAsync,
  resolveStorePath,
} from "../../src/plugin-sdk/session-store-runtime.js";
import { runOpenClawAgentWriteTransaction } from "../../src/state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.js";

const { values } = parseArgs({ options: { allocations: { type: "boolean" } } });
const gc = global.gc;
assert(gc, "Run the benchmark with --expose-gc");
const agentIds = ["main", "perf-two", "perf-three"];
const thread = "999";
const supervision = `harness:codex:supervision:${createHash("sha256").update("synthetic-thread").digest("hex")}`;
const workload: Array<{
  name: string;
  selection: SessionEntryKeySelection;
  originalMatch: (key: string) => boolean;
  matches: number;
}> = [
  {
    name: "discord",
    selection: { kind: "segment", segment: thread },
    originalMatch: (key) => /:999(?::|$)/i.test(key),
    matches: 6,
  },
  {
    name: "codex",
    selection: { kind: "agent-rest", rests: [supervision] },
    originalMatch: (key) => key.endsWith(`:${supervision}`),
    matches: 3,
  },
];

await withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
  const scopes = agentIds.map((agentId) => ({
    agentId,
    env,
    storePath: resolveStorePath(undefined, { agentId, env }),
  }));
  for (const { agentId } of scopes) {
    const examples = [
      `discord:channel:${thread}`,
      `discord:channel:111:thread:${thread}:branch`,
      `discord:channel:${thread}00`,
      supervision,
      `${supervision}:other`,
    ];
    for (let offset = 0; offset < 5_000; offset += 100) {
      runOpenClawAgentWriteTransaction(
        (db) => {
          for (let index = offset; index < offset + 100; index++) {
            writeSessionEntry(
              db,
              `agent:${agentId}:${examples[index] ?? `dashboard:synthetic-${index}`}`,
              {
                sessionId: `synthetic-${agentId}-${index}`,
                updatedAt: 1_790_000_000_000 + index,
                label: `Synthetic session ${index}`,
                status: "done",
                delivery: { kind: "internal" },
                activeWriterRunId: `synthetic-writer-${index}`,
                pluginExtensions: {
                  synthetic: { digest: createHash("sha512").update(String(index)).digest("hex") },
                },
              },
            );
          }
        },
        { agentId, env },
      );
    }
  }
  const raw = await Promise.all(scopes.map(readSessionEntrySummariesInWorker));
  assert.deepEqual(
    raw.map((entries) => entries.length),
    [5_000, 5_000, 5_000],
  );
  for (const { name, selection, originalMatch, matches } of workload) {
    const read = async (arm: "A" | "B") => {
      const readAgent = async (scope: (typeof scopes)[number]) =>
        arm === "A"
          ? (await listSessionEntriesAsync(scope)).filter(({ sessionKey }) =>
              originalMatch(sessionKey),
            )
          : listSessionEntriesByKeyAsync({ ...scope, keySelection: selection });
      if (name === "codex") {
        return (await Promise.all(scopes.map(readAgent))).flat();
      }
      const rows = [];
      for (const scope of scopes) {
        rows.push(...(await readAgent(scope)));
      }
      return rows;
    };
    const expected = await read("A");
    assert.equal(expected.length, matches);
    assert.deepEqual(await read("B"), expected);
    const bounded = await Promise.all(
      scopes.map((scope) =>
        readSessionEntrySummariesInWorker({ ...scope, keySelection: selection }),
      ),
    );
    assert.equal(bounded.flat().length, matches);
    console.log(
      JSON.stringify({
        name,
        baselineEntries: raw.reduce((count, entries) => count + entries.length, 0),
        selectedEntries: matches,
        baselineReplyBytes: raw.reduce(
          (bytes, entries) => bytes + serialize(entries).byteLength,
          0,
        ),
        selectedReplyBytes: bounded.reduce(
          (bytes, entries) => bytes + serialize(entries).byteLength,
          0,
        ),
      }),
    );
    const calls = 8;
    for (let round = 0; round < 5; round++) {
      for (const arm of round % 2 ? ["B", "A2", "A1"] : ["A1", "A2", "B"]) {
        gc();
        const inspector = values.allocations ? new Session() : undefined;
        if (inspector) {
          await startCollectedHeapSampling(inspector, 4_096);
        }
        const load = loadavg()[0];
        const cpu = process.threadCpuUsage();
        const processCpu = process.cpuUsage();
        const start = performance.now();
        let result;
        for (let call = 0; call < calls; call++) {
          result = await read(arm === "B" ? "B" : "A");
        }
        const wallMs = (performance.now() - start) / calls;
        const { user, system } = process.threadCpuUsage(cpu);
        const totalCpu = process.cpuUsage(processCpu);
        let heapBytes;
        if (inspector) {
          heapBytes =
            sumSampledHeapBytes((await inspector.post("HeapProfiler.stopSampling")).profile.head) /
            calls;
          inspector.disconnect();
        }
        assert.deepEqual(result, expected);
        console.log(
          JSON.stringify({
            name,
            round,
            arm,
            calls,
            cpuUs: (user + system) / calls,
            processCpuUs: (totalCpu.user + totalCpu.system) / calls,
            wallMs,
            load,
            heapBytes,
          }),
        );
      }
    }
  }
});
