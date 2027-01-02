import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { SubagentRunRecord } from "../../src/agents/subagents/registry/subagent-registry.types.js";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    source: { type: "string" },
    fixture: { type: "string" },
    allocation: { type: "boolean", default: false },
  },
});
assert(
  values.output && values.fixture && global.gc,
  "Pass --output and --fixture, and launch with --expose-gc",
);
assert(path.isAbsolute(values.output), "Output must be an absolute path");
const stateDir = values.fixture;
process.env.OPENCLAW_HOME = stateDir;
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
const ownerUrl = new URL("../../src/gateway/session-restart-resume-discovery.ts", import.meta.url)
  .href;
let sourceLoaded = false;
const hook = registerHooks({
  load(url, context, nextLoad) {
    if (url === ownerUrl && values.source) {
      sourceLoaded = true;
      return {
        format: "module-typescript",
        source: readFileSync(values.source, "utf8"),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
const { subagentRuns } =
  await import("../../src/agents/subagents/registry/subagent-registry-memory.js");
const { prepareRestartStores } =
  await import("../../src/gateway/session-restart-resume-discovery.js");
const { resolveSessionStorePathCore } = await import("../../src/config/sessions/paths.js");
assert(!values.source || sourceLoaded, "Baseline source was not loaded");
assert.equal(subagentRuns.size, 0);
const { listSessionEntriesReadOnly } =
  await import("../../src/config/sessions/session-accessor.js");
const sessions = listSessionEntriesReadOnly({ agentId: "main" }, { deferParticipants: true }).map(
  ({ sessionKey, entry }) => ({ key: sessionKey, entry }),
);
assert(sessions.length >= 10_800, "Fixture must contain at least 10,800 sessions");
const parents = sessions.filter(({ entry }) => entry.archivedAt === undefined && !entry.incognito);
assert(parents.length >= 2_150);
for (let index = 0; index < 4_300; index++) {
  const parent = parents[Math.floor(index / 2)]!;
  const entry: SubagentRunRecord = {
    runId: `child-${index}`,
    childSessionKey: `agent:main:subagent:synthetic-${index}`,
    childAgentId: "main",
    requesterSessionKey: parent.key,
    requesterAgentId: "main",
    requesterDisplayKey: "synthetic",
    completionRequesterSessionId: parent.entry.sessionId,
    completionRequesterLifecycleRevision: parent.entry.lifecycleRevision,
    task: "synthetic retained result",
    cleanup: "keep",
    createdAt: 1,
    expectsCompletionMessage: true,
    execution: { status: "terminal", endedAt: 2, outcome: { status: "ok" } },
    completion: { required: true, resultText: "synthetic result", capturedAt: 2 },
    delivery: { status: "pending" },
    requesterTurnRunId: `parent-${Math.floor(index / 2)}`,
    requesterTurnYielded: true,
  };
  subagentRuns.set(entry.runId, entry);
}
async function discover() {
  const prepared = await prepareRestartStores(
    {
      context: {},
      signal: new AbortController().signal,
      log: {
        warn: (message) => {
          throw new Error(message);
        },
      },
    },
    [
      {
        agentId: "main",
        physicalAgentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
    ],
  );
  return prepared?.[0]?.entries.length ?? 0;
}
for (let warmup = 0; warmup < 20; warmup++) {
  await discover();
}
global.gc();
const inspector = new Session();
if (values.allocation) {
  inspector.connect();
  await inspector.post("HeapProfiler.startSampling", {
    samplingInterval: 1024,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
}
const trials = [];
for (let trial = 0; trial < 20; trial++) {
  const cpu = process.cpuUsage();
  const start = performance.now();
  const discovered = await discover();
  const wallMs = performance.now() - start;
  const used = process.cpuUsage(cpu);
  trials.push({ wallMs, cpuMs: (used.user + used.system) / 1000, discovered });
}
let sampledBytes: number | undefined;
if (values.allocation) {
  const { profile } = await inspector.post("HeapProfiler.stopSampling");
  sampledBytes = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
  writeFileSync(`${values.output}.heapprofile`, JSON.stringify(profile));
  inspector.disconnect();
}
writeFileSync(
  values.output,
  JSON.stringify({
    source: values.source ?? "candidate",
    fixture: values.fixture,
    sessions: sessions.length,
    children: subagentRuns.size,
    load: loadavg(),
    trials,
    sampledBytes,
  }) + "\n",
  { flag: "wx" },
);
subagentRuns.clear();
hook.deregister();
const { closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const { closeDefaultRetainedNativeWorkerSource } =
  await import("../../src/infra/worker-native-lifecycle.js");
await closeOpenClawAgentDatabasesAsync();
await closeOpenClawStateDatabaseAsync();
await closeDefaultRetainedNativeWorkerSource();
