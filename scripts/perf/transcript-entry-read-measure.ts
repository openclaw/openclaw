/**
 * Use a disposable clone of a synthetic SQLite fixture and a synthetic workspace.
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/transcript-entry-read-measure.ts
 *   <seed|measure> <sqlite-path> <workspace> [turns] [parent-placement-source.ts]
 * Run five serial, counterbalanced A1/A2/B rounds in fresh processes. Compare warm
 * request-hook CPU, wall time and collected allocation, with the same history digest.
 */
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { Session, type HeapProfiler } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { sessionManagerReadTranscriptBranch } from "../../src/agents/sessions/session-manager-view-types.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.js";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.js";

const [mode, storePath, workspace, turnsArg = "24", parent] = process.argv.slice(2);
const turns = Number(turnsArg);
const gc = globalThis.gc;
assert(
  (mode === "seed" || mode === "measure") &&
    storePath &&
    workspace &&
    gc &&
    Number.isSafeInteger(turns) &&
    turns > 0,
);
const replaced = registerPerfOwnerReplacement(
  new URL("../../src/agents/sessions/background-result-placement.ts", import.meta.url).href,
  parent,
);
const { createBackgroundResultPlacement } =
  await import("../../src/agents/sessions/background-result-placement.js");
assert(!parent || replaced(), "Parent placement was not loaded");
const { DefaultResourceLoader } = await import("../../src/agents/sessions/resource-loader.js");
const { SessionManager } = await import("../../src/agents/sessions/session-manager.js");
const { withSelectedTranscriptReader } =
  await import("../../src/agents/sessions/session-manager-reader.test-support.js");
const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
const { upsertSessionEntryCore } = await import("../../src/config/sessions/session-accessor.js");
const { replaceTranscriptEvents } =
  await import("../../src/config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
const { reconcileSessionTranscriptIndexInTransaction } =
  await import("../../src/config/sessions/session-transcript-index.js");
const { runOpenClawAgentWriteTransaction } = await import("../../src/state/openclaw-agent-db.js");
const { createOpenClawTestState } = await import("../../src/test-utils/openclaw-test-state.js");
const state = await createOpenClawTestState({
  label: "transcript-entry-read",
  scenario: "minimal",
});
const cases = [
  { name: "large-text", events: 128, blocks: 2, rows: 0 },
  { name: "nested", events: 128, blocks: 16, rows: 48 },
  { name: "small-control", events: 12, blocks: 1, rows: 0 },
];
const before = loadavg();
const results = [];

function lookupBytes(node: HeapProfiler.SamplingHeapProfileNode): number {
  if (node.callFrame.functionName === "getEntry") {
    return sumSampledHeapBytes(node);
  }
  return node.children.reduce((sum, child) => sum + lookupBytes(child), 0);
}

try {
  const config = { session: { maintenance: { maxDiskBytes: 100 * 1024 ** 3 } } };
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
  for (const shape of cases) {
    const sessionId = `fixture-transcript-entry-read-${shape.name}`;
    const scope = { agentId: "main", sessionId, sessionKey: `agent:main:${sessionId}`, storePath };
    if (mode === "seed") {
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: Date.now() });
      const timestamp = "2026-01-01T00:00:00.000Z";
      await replaceTranscriptEvents(scope, [
        { type: "session", version: 4, id: sessionId, cwd: workspace, timestamp },
        ...Array.from({ length: shape.events }, (_event, index) => ({
          type: "message",
          id: `tool-${index}`,
          parentId: index ? `tool-${index - 1}` : null,
          timestamp,
          message: {
            role: "toolResult",
            toolCallId: `call-${index}`,
            toolName: "read",
            timestamp: index,
            isError: false,
            content: Array.from({ length: shape.blocks }, (_, block) => ({
              type: "text",
              text: `${index}:${block}: synthetic output`.padEnd(
                shape.name === "small-control" ? 128 : 65_536 / shape.blocks,
                "x",
              ),
            })),
            details: {
              rows: Array.from({ length: shape.rows }, (_, row) => ({ ranges: [[row, row + 1]] })),
            },
          },
        })),
      ]);
      runOpenClawAgentWriteTransaction(
        ({ db }) => reconcileSessionTranscriptIndexInTransaction(db, sessionId),
        { agentId: scope.agentId, path: storePath },
      );
      continue;
    }
    const result = await withSelectedTranscriptReader(
      scope,
      async () => {
        const open = () =>
          SessionManager.openAsync(scope, workspace, { maxEvents: 256, maxBytes: 16 * 1024 ** 2 });
        const initial = await open();
        const history = initial[sessionManagerReadTranscriptBranch]();
        assert.equal(history.length, shape.events);
        assert(history[0]?.type === "message" && Object.isFrozen(history[0].message));
        const digest = hash("sha256", JSON.stringify(history));
        const phases = [];
        for (const phase of ["warmup", "owner-time", "owner-alloc", "turn-time", "turn-alloc"]) {
          const ownerOnly = phase.startsWith("owner");
          const allocate = phase.endsWith("alloc");
          const count = phase === "warmup" ? 6 : turns;
          const managers = ownerOnly ? await Promise.all(Array.from({ length: count }, open)) : [];
          gc();
          const inspector = new Session();
          if (allocate) {
            await startCollectedHeapSampling(inspector, 1024);
          }
          const wallMs: number[] = [];
          const startCpu = process.threadCpuUsage();
          let last = initial;
          for (let index = 0; index < count; index++) {
            const start = performance.now();
            const manager = managers[index] ?? (await open());
            if (!ownerOnly) {
              await new DefaultResourceLoader({
                cwd: workspace,
                agentDir: path.dirname(storePath),
              }).reload();
            }
            const placement = createBackgroundResultPlacement(manager);
            try {
              assert.equal(await placement.beforeRequest(), undefined);
            } finally {
              placement.dispose();
            }
            wallMs.push(performance.now() - start);
            last = manager;
          }
          const cpu = process.threadCpuUsage(startCpu);
          let bytes;
          if (allocate) {
            const { profile } = await inspector.post("HeapProfiler.stopSampling");
            inspector.disconnect();
            bytes = {
              total: sumSampledHeapBytes(profile.head),
              getEntry: lookupBytes(profile.head),
            };
          }
          assert.equal(
            hash("sha256", JSON.stringify(last[sessionManagerReadTranscriptBranch]())),
            digest,
          );
          if (phase !== "warmup") {
            phases.push({ phase, cpuUs: cpu.user + cpu.system, wallMs, bytes });
          }
        }
        return { ...shape, digest, phases };
      },
      true,
    );
    results.push(result);
  }
  console.log(JSON.stringify({ turns, before, after: loadavg(), results }));
} finally {
  await state.cleanup();
}
