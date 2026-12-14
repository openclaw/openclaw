import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { SessionPendingInputAuthorityFacts } from "../../src/config/sessions/session-pending-input-authority.js";
import type { SessionMutationAuthorization } from "../../src/gateway/server-methods/types.js";
import { sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { nowMs, prepareOverlap, quantiles, runPair } from "./chat-send-persist-overlap.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    iterations: { type: "string" },
    arm: { type: "string" },
    cold: { type: "boolean", default: false },
    sessions: { type: "string", default: "10000" },
    mode: { type: "string", default: "timing" },
    writers: { type: "string", default: "4" },
  },
});
assert(values["state-dir"], "--state-dir must name a new synthetic directory");
const paired = values.mode === "overlap";
assert(paired || values.mode === "timing" || values.mode === "allocation");
assert(!paired || process.platform === "linux", "Overlap mode requires Linux");
assert(paired || (!values.cold && !values.arm));
assert(values.arm === undefined || values.arm === "control" || values.arm === "verification");
const iterations = Number(values.iterations ?? (paired ? 100 : 2000)),
  sessions = Number(values.sessions),
  writers = Number(values.writers);
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(Number.isSafeInteger(sessions) && sessions >= 32);
assert(Number.isSafeInteger(writers) && writers >= 0 && writers < 16);
const stateDir = path.resolve(values["state-dir"]);
await mkdir(path.dirname(stateDir), { recursive: true });
await mkdir(stateDir);
if (paired && !values.arm) {
  writeFileSync(
    1,
    JSON.stringify(runPair(stateDir, sessions, iterations, writers, values.cold)) + "\n",
  );
  process.exit(0);
}
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.OPENCLAW_HOME = stateDir;
const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } =
  await import("../../src/config/runtime-snapshot.js");
const {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
  closeOpenClawAgentDatabasesAsync,
} = await import("../../src/state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const { replaceSessionEntryInDatabase } =
  await import("../../src/config/sessions/session-accessor.sqlite-entry-mutation.js");
const { replaceSessionEntry } =
  await import("../../src/config/sessions/session-accessor.sqlite-entry.js");
const { appendTranscriptMessage } =
  await import("../../src/config/sessions/session-accessor.sqlite-transcript-write.js");
const { stageSessionPendingInput } =
  await import("../../src/config/sessions/session-accessor.pending-inputs.js");
const { acquireSessionInputActor, withSessionInputActor } =
  await import("../../src/config/sessions/session-input-actor.js");
const { createSessionSharingInputAuthority } =
  await import("../../src/gateway/session-sharing-read.js");
const { withSessionSharingTarget } = await import("../../src/gateway/session-sharing-policy.js");
const { withDiagnosticsTimelineObserver } = await import("../../src/infra/diagnostics-timeline.js");
const { getTrackedWorkerPoolSnapshot, sampleTrackedWorkerMemory } =
  await import("../../src/infra/worker-cpu.js");
const cfg = {
  logging: {
    level: "silent" as const,
    consoleLevel: "silent" as const,
    file: path.join(stateDir, "run.log"),
  },
};
setRuntimeConfigSnapshot(cfg);
const database = openOpenClawAgentDatabase({ agentId: "main" });
if (paired) {
  assert(realpathSync(database.path).startsWith(realpathSync(stateDir) + path.sep));
}
const scope = (index: number) => ({
  agentId: "main",
  storePath: database.path,
  sessionKey: `agent:main:persist-${index}`,
  sessionId: `persist-${index}`,
});
runOpenClawAgentWriteTransaction(
  (db) => {
    for (let index = 0; index < sessions; index++) {
      replaceSessionEntryInDatabase(db, scope(index).sessionKey, {
        sessionId: scope(index).sessionId,
        updatedAt: 1,
        status: index < 32 ? undefined : "done",
        ...(paired && index >= 32 ? { label: "Synthetic history ".repeat(1024) } : {}),
        skillsSnapshot: { prompt: "Synthetic retained instructions. ".repeat(32), skills: [] },
      });
    }
  },
  { agentId: "main", path: database.path },
);
const actors: NonNullable<Awaited<ReturnType<typeof acquireSessionInputActor>>>[] = [];
const phases = new Map<string, number[]>();
const latencies: number[] = [];
let authorityReads = 0,
  preparedChecks = 0,
  backgroundWrites = 0;
const inspector = new Session();
let inspectorConnected = false;
async function memoryCheckpoint(phase: "live" | "afterCleanup") {
  await delay(3000);
  const beforeGc = process.memoryUsage();
  if (!inspectorConnected) {
    inspector.connect();
    inspectorConnected = true;
  }
  await inspector.post("HeapProfiler.collectGarbage");
  await setImmediate();
  const afterMainGc = process.memoryUsage();
  const requestedAt = performance.now();
  let workers = sampleTrackedWorkerMemory();
  const fresh = () =>
    workers.workerHeapSampledCount === workers.workerCount &&
    workers.workerHeaps.every(
      ({ sampleAgeMs }) =>
        sampleAgeMs !== undefined && sampleAgeMs <= performance.now() - requestedAt + 1,
    );
  if (workers.workerCount > 0) {
    do {
      await delay(10);
      workers = sampleTrackedWorkerMemory({ refresh: false });
    } while (!fresh() && performance.now() - requestedAt < 1000);
  }
  return {
    phase,
    quiescenceMs: 3000,
    beforeGc,
    afterMainGc,
    workerSampleWaitMs: performance.now() - requestedAt,
    fresh: fresh(),
    workers,
    pools: getTrackedWorkerPoolSnapshot(),
  };
}
const memoryCheckpoints: Awaited<ReturnType<typeof memoryCheckpoint>>[] = [];
const pauses: Array<{ kind: number; duration: number }> = [];
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    const { kind } = (entry as typeof entry & { detail: { kind: number } }).detail;
    pauses.push({ kind, duration: entry.duration });
  }
});
async function measure() {
  try {
    for (let index = 0; index < 16; index++) {
      const target = scope(index);
      const actor = await acquireSessionInputActor(
        { ...target, target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] } },
        { assertCurrent() {}, assertReadable() {} },
      );
      assert(actor);
      actors.push(actor);
    }
    const authorities = actors.map((_actor, index) => {
      const target = scope(index);
      let current: Parameters<Parameters<typeof withSessionSharingTarget>[1]>[0] | undefined;
      let selection: Parameters<typeof withSessionSharingTarget>[2];
      const check = (facts: SessionPendingInputAuthorityFacts) => {
        assert.equal(facts.sessionKey, target.sessionKey);
        assert.equal(facts.entry?.sessionId, target.sessionId);
      };
      const authorization: SessionMutationAuthorization = {
        assertTargetCurrent() {
          throw new Error("Target-specific authorization is outside this benchmark");
        },
        assertCurrent() {
          assert(current);
          current.assertCurrent();
          assert.equal(current.target?.entry.sessionId, target.sessionId);
        },
        withCurrent: (consume) => {
          authorityReads++;
          return withSessionSharingTarget(
            { cfg, ...target },
            (read) => {
              selection ??= read.selection;
              current = read;
              try {
                authorization.assertCurrent();
                return consume();
              } finally {
                current = undefined;
              }
            },
            selection,
          );
        },
        withPreparedCurrent(facts, consume, assertSourceCurrent) {
          preparedChecks++;
          assertSourceCurrent();
          check(facts);
          return consume();
        },
      };
      const authority = createSessionSharingInputAuthority({ client: null }, authorization, () => {
        assert(current);
        return current;
      });
      assert(authority);
      return authority;
    });
    let overlap: Awaited<ReturnType<typeof prepareOverlap>> | undefined;
    async function run(index: number, measured: boolean) {
      const slot = ((index % 16) + 16) % 16,
        target = scope(slot),
        runId = `persist-run-${index}`;
      const background = Array.from({ length: writers }, async (_, lane) => {
        const other = scope(16 + lane);
        if (lane % 2) {
          await appendTranscriptMessage(other, {
            message: {
              role: "assistant",
              content: "Synthetic background append",
              timestamp: index + 100,
            },
          });
        } else {
          await replaceSessionEntry(other, {
            sessionId: other.sessionId,
            updatedAt: index + 100,
            label: `Synthetic update ${index}`,
          });
        }
        if (measured) {
          backgroundWrites++;
        }
      });
      const start = overlap ? nowMs() : performance.now();
      let queueMs = 0,
        executionMs = 0;
      const stage = () =>
        withSessionInputActor({ phase: "acceptInput", acquire: async () => actors[slot] }, () =>
          stageSessionPendingInput(target, {
            runId,
            message: {
              role: "user",
              content: "Synthetic input",
              timestamp: index + 100,
              idempotencyKey: `${runId}:user`,
            },
            authority: authorities[slot],
            assertCurrent() {},
            prepareMessageAfterIdempotencyCheck: (message) => message,
          }),
        );
      const staging = (
        measured
          ? withDiagnosticsTimelineObserver((name, _attributes, durationMs) => {
              const begin = performance.now();
              return () => {
                const samples = phases.get(name) ?? [];
                const duration = durationMs ?? performance.now() - begin;
                samples.push(duration);
                if (overlap && name === "session.actor.command.queue") {
                  queueMs += duration;
                }
                if (overlap && name === "session.actor.command.execute") {
                  executionMs += duration;
                }
                phases.set(name, samples);
              };
            }, stage)
          : stage()
      ).then((receipt) => {
        assert(receipt?.state === "queued");
        if (measured) {
          const end = overlap ? nowMs() : performance.now();
          latencies.push(end - start);
          overlap?.admissions.push({ start, end, queueMs, executionMs });
        }
        return receipt;
      });
      const [receipt] = await Promise.all([staging, ...background]).catch(
        async (error: unknown) => {
          await Promise.allSettled([staging, ...background]);
          throw error;
        },
      );
      receipt.finish("interrupted", "failed");
      await receipt.settled?.();
    }
    for (let index = -16; index < 0; index++) {
      await run(index, false);
    }
    authorityReads = 0;
    preparedChecks = 0;
    await setImmediate();
    if (paired) {
      overlap = await prepareOverlap(database.db, database.path, values.cold);
    } else {
      observer.observe({ entryTypes: ["gc"] });
    }
    if (values.mode === "allocation") {
      inspector.connect();
      inspectorConnected = true;
      await inspector.post("HeapProfiler.startSampling", {
        samplingInterval: 32768,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
    }
    const before = { load: loadavg(), memory: process.memoryUsage() };
    const main = process.threadCpuUsage(),
      total = process.cpuUsage(),
      start = performance.now();
    const verification = values.arm === "verification" ? overlap?.verify() : undefined;
    const admissions = async () => {
      for (let index = 0; index < iterations; index++) {
        overlap?.controller.signal.throwIfAborted();
        await run(index, true);
      }
    };
    const writes = admissions();
    try {
      await Promise.all([writes, verification]);
    } catch (error) {
      overlap?.controller.abort(error);
      await Promise.allSettled([writes, verification]);
      throw error;
    }
    if (overlap) {
      assert(
        phases.has("session.actor.command.queue") && phases.has("session.actor.command.execute"),
      );
      return {
        ...overlap.finish(),
        iterations,
        sessions,
        writers,
        backgroundWrites,
        authorityReads,
        preparedChecks,
        load: before.load,
        elapsedMs: performance.now() - start,
      };
    }
    const elapsedMs = performance.now() - start,
      mainUsed = process.threadCpuUsage(main),
      totalUsed = process.cpuUsage(total);
    const sampledBytes =
      values.mode === "allocation"
        ? sumSampledHeapBytes((await inspector.post("HeapProfiler.stopSampling")).profile.head)
        : undefined;
    await setImmediate();
    observer.disconnect();
    const after = { load: loadavg(), memory: process.memoryUsage() };
    memoryCheckpoints.push(await memoryCheckpoint("live"));
    return {
      mode: values.mode,
      iterations,
      sessions,
      writers,
      elapsedMs,
      authorityReads,
      preparedChecks,
      backgroundWrites,
      mainCpuMs: (mainUsed.user + mainUsed.system) / 1000,
      totalCpuMs: (totalUsed.user + totalUsed.system) / 1000,
      sampledAllocatedBytes: sampledBytes,
      stageMs: quantiles(latencies),
      phases: Object.fromEntries([...phases].map(([name, samples]) => [name, quantiles(samples)])),
      gc: {
        count: pauses.length,
        totalMs: pauses.reduce((sum, value) => sum + value.duration, 0),
        maxMs: Math.max(0, ...pauses.map((value) => value.duration)),
        byKind: Object.fromEntries(
          [...new Set(pauses.map((value) => value.kind))].map((kind) => {
            const durations = pauses.filter((value) => value.kind === kind).map((v) => v.duration);
            return [
              kind,
              { ...quantiles(durations), totalMs: durations.reduce((a, b) => a + b, 0) },
            ];
          }),
        ),
      },
      before,
      after,
      memoryCheckpoints,
    };
  } finally {
    observer.disconnect();
    for (const actor of actors.splice(0)) {
      await actor.actor.release();
    }
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    clearRuntimeConfigSnapshot();
  }
}
try {
  const result = await measure();
  if (!paired) {
    memoryCheckpoints.push(await memoryCheckpoint("afterCleanup"));
  }
  console.log(JSON.stringify(result));
} finally {
  inspector.disconnect();
}
