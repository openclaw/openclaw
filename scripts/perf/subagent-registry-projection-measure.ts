// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/subagent-registry-projection-measure.ts <parent-checkout> [timing|allocation|work-count] [synthetic-entries.json]
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Session, type HeapProfiler } from "node:inspector/promises";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SubagentRunRecord } from "../../src/agents/subagents/registry/subagent-registry.types.js";
import type { SessionEntry } from "../../src/config/sessions/types.js";

const [target, mode = "timing", entriesPath = "-", sampleRepo] = process.argv.slice(2);
assert(target && (mode === "timing" || mode === "allocation" || mode === "work-count"));
if (!sampleRepo) {
  let digest: string | undefined;
  const rounds = mode === "work-count" ? 1 : 5;
  for (let round = 0; round < rounds; round++) {
    const arms = ["A1", "A2", "B"] as const;
    for (const arm of round % 2 ? arms.toReversed() : arms) {
      const child: SpawnSyncReturns<string> = spawnSync(
        process.execPath,
        [
          "--expose-gc",
          "--import",
          fileURLToPath(new URL("../tsx.mjs", import.meta.url)),
          fileURLToPath(import.meta.url),
          target,
          mode,
          entriesPath,
          arm === "B" ? process.cwd() : path.resolve(target),
        ],
        { encoding: "utf8" },
      );
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      const result: { digest?: string; prepareActiveCalls?: number } = JSON.parse(child.stdout);
      if (mode === "work-count") {
        assert.equal(result.prepareActiveCalls, arm === "B" ? 1 : 8, arm);
      } else {
        assert(result.digest);
        digest ??= result.digest;
        assert.equal(result.digest, digest, arm);
      }
      console.log(JSON.stringify({ round, arm, ...result }));
    }
  }
} else {
  const isolatedState = mkdtempSync(path.join(tmpdir(), "subagent-projection-"));
  process.env.OPENCLAW_STATE_DIR = isolatedState;
  process.env.OPENCLAW_CONFIG_PATH = path.join(isolatedState, "openclaw.json");
  // Start at the admitted, resident row boundary. No runtime storage or transport setup.
  process.env.VITEST = "true";
  delete process.env.OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE;
  const load = (file: string) => pathToFileURL(path.join(sampleRepo, "src", file)).href;
  const {
    createSessionRowProjectionContext,
  }: typeof import("../../src/gateway/session-row-projection-context.js") = await import(
    load("gateway/session-row-projection-context.ts")
  );
  const {
    createSubagentSessionListReadView,
  }: typeof import("../../src/agents/subagents/registry/subagent-registry-state.js") = await import(
    load("agents/subagents/registry/subagent-registry-state.ts")
  );
  const {
    subagentRuns,
  }: typeof import("../../src/agents/subagents/registry/subagent-registry-memory.js") =
    await import(load("agents/subagents/registry/subagent-registry-memory.ts"));
  const {
    projectGatewaySessionRunState,
  }: typeof import("../../src/gateway/session-utils-display.js") = await import(
    load("gateway/session-utils-display.ts")
  );
  const { buildGatewaySessionRow }: typeof import("../../src/gateway/session-utils-row.js") =
    await import(load("gateway/session-utils-row.ts"));
  const { resolveSessionChildOwners }: typeof import("../../src/gateway/session-utils-core.js") =
    await import(load("gateway/session-utils-core.ts"));
  const { registerAgentRunContext }: typeof import("../../src/infra/agent-run-registry.js") =
    await import(load("infra/agent-run-registry.ts"));
  const {
    reserveSwarmRun,
    bindSwarmRunReservation,
  }: typeof import("../../src/agents/subagents/swarm/swarm-scheduler.js") = await import(
    load("agents/subagents/swarm/swarm-scheduler.ts")
  );
  const {
    getSubagentRunRuntimeKey,
  }: typeof import("../../src/agents/subagents/registry/subagent-run-generation.js") = await import(
    load("agents/subagents/registry/subagent-run-generation.ts")
  );

  const cfg = {};
  const start = Date.UTC(2026, 11, 5);
  let now = start;
  let epoch = 0;
  const sessionKeys = Array.from(
    { length: 10_800 },
    (_, i) => `agent:main:${i < 400 ? "subagent" : i < 500 ? "cron" : "dashboard"}:fixture-${i}`,
  );
  const store: Record<string, SessionEntry> =
    entriesPath === "-"
      ? Object.fromEntries(
          sessionKeys.map((key, i) => [key, { sessionId: `id-${i}`, updatedAt: start - i }]),
        )
      : JSON.parse(readFileSync(entriesPath, "utf8"));
  assert.equal(Object.keys(store).length, sessionKeys.length);
  assert(sessionKeys.every((key) => Object.hasOwn(store, key)));
  const original: SubagentRunRecord[] = [];
  for (const [i, key] of sessionKeys.slice(0, 400).entries()) {
    const requesterSessionKey =
      i % 19 === 0
        ? "agent:main:subagent:missing"
        : sessionKeys[i % 5 ? i - (i % 5) : 400 + i / 5]!;
    const entry = store[key]!;
    entry.spawnedBy = requesterSessionKey;
    entry.spawnDepth = i % 5 ? 2 : 1;
    const run: SubagentRunRecord = {
      runId: `run-${i}`,
      childSessionKey: key,
      requesterSessionKey,
      requesterDisplayKey: requesterSessionKey,
      childAgentId: "main",
      requesterAgentId: "main",
      generation: 1,
      createdAt: start - 1000,
      task: "Synthetic subagent",
      cleanup: "keep",
      execution:
        i % 10 === 1
          ? { status: "running", startedAt: start - 1000 }
          : i % 10 === 2
            ? { status: "queued" }
            : { status: "terminal", startedAt: start - 1000, endedAt: start - 100 },
      delivery: { status: "not_required" },
      ...(i % 10 === 2
        ? {
            collect: true,
            groupId: requesterSessionKey,
            swarmRequesterSessionKey: requesterSessionKey,
          }
        : {}),
    };
    subagentRuns.set(run.runId, run);
    if (run.execution.status === "running") {
      registerAgentRunContext(run.runId, {
        sessionKey: key,
        agentId: "main",
        projectSessionActive: true,
      });
    } else if (run.groupId) {
      assert(
        reserveSwarmRun({
          groupId: run.groupId,
          runId: run.runId,
          maxConcurrent: 1,
          activeRunIds: [],
        }),
      );
      bindSwarmRunReservation(run.runId, getSubagentRunRuntimeKey(run));
    }
    original.push(run);
  }

  Date.now = () => now;
  const context = createSessionRowProjectionContext(
    createSubagentSessionListReadView({ env: process.env }),
    { state: () => ({ cfg, epoch, disposed: false }), prepareRegistry: () => undefined },
  );
  const matching = () => [];
  const noop = () => undefined;
  const prepare = () => context.prepare(epoch, cfg, matching, noop, noop);
  function replay(minutes: number) {
    let changedPrepareMs = 0;
    // 160 row prepares/s and 24 keyed changes/minute. Replay the schedule without idle sleeps.
    for (let tick = 0; tick < minutes * 9600; tick++) {
      epoch++;
      now = start + Math.floor((epoch * 1000) / 160);
      let key = sessionKeys[epoch % sessionKeys.length]!;
      if (epoch % 400 === 0) {
        const change = epoch / 400;
        const run = original[(Math.floor((change - 1) / 3) % 40) * 10]!;
        key = run.childSessionKey;
        if (change % 3 === 1) {
          subagentRuns.delete(run.runId);
          subagentRuns.confirmRetirement(run);
        } else {
          const next = {
            ...run,
            generation: change + 1,
            requesterSessionKey: change % 3 === 2 ? sessionKeys[490]! : run.requesterSessionKey,
          };
          subagentRuns.set(next.runId, next);
          subagentRuns.commitOwnership(next);
        }
        const before = performance.now();
        prepare();
        changedPrepareMs += performance.now() - before;
      } else {
        prepare();
      }
      projectGatewaySessionRunState({ key, entry: store[key], now, rowContext: context.current });
    }
    return changedPrepareMs;
  }
  const digest = createHash("sha256");
  function recordMatrix() {
    const rowContext = context.current;
    for (const key of [sessionKeys[1]!, sessionKeys[2]!]) {
      assert.equal(rowContext.subagentRuns.getSessionDisplayFacts(key)?.active, true);
    }
    const childLinks = new Map<string, { key: string; entry: SessionEntry }[]>();
    const owners = new Map<string, readonly string[]>();
    for (const [key, entry] of Object.entries(store)) {
      const parents = resolveSessionChildOwners({
        key,
        entry,
        now,
        subagentRuns: rowContext.subagentRuns,
      });
      owners.set(key, parents);
      for (const parent of parents) {
        const links = childLinks.get(parent) ?? [];
        links.push({ key, entry });
        childLinks.set(parent, links);
      }
    }
    for (const key of [...sessionKeys.slice(0, 500), sessionKeys.at(-1)!]) {
      const row = buildGatewaySessionRow({
        cfg,
        key,
        entry: store[key],
        store,
        storePath: isolatedState,
        agentId: "main",
        childLinks: childLinks.get(key),
        rowContext,
        now,
        modelCatalog: [],
        lightweightListRow: true,
        skipTranscriptUsageFallback: true,
      });
      digest.update(JSON.stringify([row, owners.get(key)]));
    }
  }

  async function measureUnchangedPrepares() {
    const inspector = new Session();
    inspector.connect();
    try {
      await inspector.post("Profiler.enable");
      await inspector.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
      const root = original[1]!.requesterSessionKey;
      for (epoch = 1; epoch <= 8; epoch++) {
        now++;
        prepare();
        assert(context.current.subagentRuns.countActiveDescendantRuns(root) > 0);
      }
      const { result } = await inspector.post("Profiler.takePreciseCoverage");
      const prepareActiveCalls = result
        .filter((script) => script.url.endsWith("/subagent-active-descendants.ts"))
        .flatMap((script) => script.functions)
        .filter((fn) => fn.functionName === "prepareActive")
        .reduce((total, fn) => total + fn.ranges[0]!.count, 0);
      return { prepareActiveCalls };
    } finally {
      inspector.disconnect();
    }
  }

  async function measureReplay() {
    replay(2);
    recordMatrix();
    const gc = global.gc;
    assert(gc);
    gc();
    const inspector = new Session();
    const minutes = 12;
    let sampledBytes: number | undefined;
    let activeOwnerBytes: number | undefined;
    if (mode === "allocation") {
      inspector.connect();
      await inspector.post("HeapProfiler.startSampling", {
        samplingInterval: 1024,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
    }
    const loadBefore = loadavg()[0];
    const before = performance.now();
    const cpu = process.threadCpuUsage();
    const changedPrepareMs = replay(minutes);
    const elapsed = performance.now() - before;
    const usage = process.threadCpuUsage(cpu);
    if (mode === "allocation") {
      const { profile } = await inspector.post("HeapProfiler.stopSampling");
      inspector.disconnect();
      sampledBytes = 0;
      activeOwnerBytes = 0;
      function count(node: HeapProfiler.SamplingHeapProfileNode, insideOwner: boolean) {
        sampledBytes! += node.selfSize;
        const inside =
          insideOwner || node.callFrame.url.endsWith("/subagent-active-descendants.ts");
        if (inside) {
          activeOwnerBytes! += node.selfSize;
        }
        for (const child of node.children) {
          count(child, inside);
        }
      }
      count(profile.head, false);
    }
    recordMatrix();
    return {
      minutes,
      loadBefore,
      loadAfter: loadavg()[0],
      digest: digest.digest("hex"),
      wallMsPerMinute: elapsed / minutes,
      keyedPrepareMsPerMinute: changedPrepareMs / minutes,
      cpuMsPerMinute: (usage.user + usage.system) / (1000 * minutes),
      sampledBytesPerMinute: sampledBytes === undefined ? undefined : sampledBytes / minutes,
      activeOwnerBytesPerMinute:
        activeOwnerBytes === undefined ? undefined : activeOwnerBytes / minutes,
    };
  }
  try {
    console.log(
      JSON.stringify(await (mode === "work-count" ? measureUnchangedPrepares() : measureReplay())),
    );
  } finally {
    context.dispose();
    rmSync(isolatedState, { recursive: true, force: true });
  }
}
