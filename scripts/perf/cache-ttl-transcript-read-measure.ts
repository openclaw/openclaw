/**
 * Use a disposable, migrated clone of a synthetic SQLite fixture.
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/cache-ttl-transcript-read-measure.ts
 *   <seed|measure> <sqlite-path> <workspace> [parent-cache-ttl.ts]
 * Run five serial, counterbalanced A1/A2/B rounds in fresh processes.
 */
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { Session, type HeapProfiler } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { sessionManagerReadTranscriptBranch } from "../../src/agents/sessions/session-manager-view-types.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.js";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.js";

const [mode, storePath, workspace, parent] = process.argv.slice(2);
const gc = globalThis.gc;
assert(
  (mode === "seed" || mode === "measure") &&
    storePath &&
    path.isAbsolute(storePath) &&
    workspace &&
    path.isAbsolute(workspace) &&
    gc,
);

const replaced = registerPerfOwnerReplacement(
  new URL("../../src/agents/embedded-agent-runner/cache-ttl.ts", import.meta.url).href,
  parent,
);
const { readLastCacheTtlTimestamp } =
  await import("../../src/agents/embedded-agent-runner/cache-ttl.js");
assert(!parent || replaced(), "Parent cache TTL reader was not loaded");
const { settleEmbeddedAttemptStream } =
  await import("../../src/agents/embedded-agent-runner/run/attempt-stream-settle.js");
const { createAttemptNestedToolActivityState } =
  await import("../../src/agents/embedded-agent-runner/run/attempt-nested-tool-activity.js");
const { createToolResultPromptProjectionState } =
  await import("../../src/agents/embedded-agent-runner/session-prompt-state.js");
const { SessionManager } = await import("../../src/agents/sessions/session-manager.js");
const { withSelectedTranscriptReader } =
  await import("../../src/agents/sessions/session-manager-reader.test-support.js");
const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
const { createOpenClawTestState } = await import("../../src/test-utils/openclaw-test-state.js");

const sessionId = "fixture-cache-ttl-transcript-read";
const scope = { agentId: "main", sessionId, sessionKey: `agent:main:${sessionId}`, storePath };
const route = { provider: "anthropic", modelId: "claude-sonnet-4-5" };
const timestamp = 1_800_000_000_000;
const keepWarm = {
  anchorEntryId: "row-1",
  provider: route.provider,
  model: route.modelId,
  lastPingAt: timestamp + 1_000,
  pings: 1,
};
const turns = 340;
const messageCount = turns * 5;
const attempts = 32;
const state = await createOpenClawTestState({
  label: "cache-ttl-transcript-read",
  scenario: "minimal",
});

async function seed() {
  const { upsertSessionEntryCore } = await import("../../src/config/sessions/session-accessor.js");
  const { replaceTranscriptEvents } =
    await import("../../src/config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
  const { reconcileSessionTranscriptIndexInTransaction } =
    await import("../../src/config/sessions/session-transcript-index.js");
  const { runOpenClawAgentWriteTransaction } = await import("../../src/state/openclaw-agent-db.js");
  const time = new Date(timestamp).toISOString();
  const messages = Array.from({ length: turns }, (_turn, turn) => [
    { role: "user", content: `Read synthetic files ${turn}`, timestamp },
    {
      role: "assistant",
      content: Array.from({ length: 3 }, (_, call) => ({
        type: "toolCall",
        id: `call-${turn}-${call}`,
        name: "read",
        arguments: { path: `src/tool-${turn}-${call}.ts` },
      })),
      api: "anthropic-messages",
      provider: route.provider,
      model: route.modelId,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp,
    },
    ...Array.from({ length: 3 }, (_, call) => ({
      role: "toolResult",
      toolCallId: `call-${turn}-${call}`,
      toolName: "read",
      content: Array.from({ length: 8 }, (__, block) => ({
        type: "text",
        text: `Synthetic result ${turn}.${call}.${block}`.padEnd(1_024, "x"),
      })),
      details: { lines: Array.from({ length: 16 }, (__, line) => ({ range: [line, line + 1] })) },
      isError: false,
      timestamp,
    })),
  ]).flat();
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: timestamp });
  await replaceTranscriptEvents(scope, [
    { type: "session", version: 4, id: sessionId, cwd: workspace, timestamp: time },
    ...messages.map((message, index) => ({
      type: "message",
      id: `row-${index}`,
      parentId: index ? `row-${index - 1}` : null,
      timestamp: time,
      message,
    })),
    {
      type: "custom",
      customType: "openclaw.cache-ttl",
      id: "ttl",
      parentId: `row-${messages.length - 1}`,
      timestamp: time,
      data: { ...route, timestamp },
    },
  ]);
  runOpenClawAgentWriteTransaction(
    ({ db }) => reconcileSessionTranscriptIndexInTransaction(db, sessionId),
    { agentId: scope.agentId, path: storePath },
  );
}

function readBytes(node: HeapProfiler.SamplingHeapProfileNode): number {
  if (node.callFrame.functionName === "readLastCacheTtlTimestamp") {
    return sumSampledHeapBytes(node);
  }
  return node.children.reduce((bytes, child) => bytes + readBytes(child), 0);
}

async function measure() {
  return withSelectedTranscriptReader(
    scope,
    async () => {
      const open = () =>
        SessionManager.openAsync(scope, workspace, { maxEvents: 2_048, maxBytes: 32 * 1024 ** 2 });
      const initial = await open();
      const history = initial[sessionManagerReadTranscriptBranch]();
      assert.equal(history.length, messageCount + 1);
      assert.equal(history.at(-1)?.id, "ttl");
      const messages = history.flatMap((entry) =>
        entry.type === "message" ? [entry.message] : [],
      );
      assert(messages.every(Object.isFrozen), "Expected sealed hydrated messages");
      const digest = hash("sha256", JSON.stringify(history));
      type SettleInput = Parameters<typeof settleEmbeddedAttemptStream>[0];
      // SAFETY: The settlement fixture supplies the fields read by the quiet, non-compacting
      // path. Transcript operations still run on the actual hydrated SessionManager.
      const settlement = {
        attempt: {
          ...route,
          sessionId,
          sessionKey: scope.sessionKey,
          runId: "cache-ttl-perf",
          model: { api: "anthropic-messages" },
          config: {},
          promptCacheKeepWarm: keepWarm,
        },
        activeSession: { sessionId, isCompacting: false, isStreaming: false, messages },
        toolResultPromptProjectionState: createToolResultPromptProjectionState(),
        withOwnedTranscriptWrite: async <T>(run: () => T | Promise<T>) => await run(),
        subscription: {
          waitForCompactionRetry: async () => {},
          isCompactionInFlight: () => false,
          hasPendingCompactionRetry: () => false,
          getCompactionCount: () => 0,
          getCurrentAttemptAssistant: () => undefined,
          getUsageTotals: () => undefined,
          getLastAssistantUsage: () => undefined,
        },
        state: { promptError: null, promptErrorSource: null, yieldAborted: false },
        readLifecycleState: () => ({
          aborted: false,
          timedOut: false,
          timedOutDuringCompaction: false,
        }),
        markTimedOutDuringCompaction: () => {},
        getRunAbortDeadlineAtMs: () => undefined,
        onRunAbortDeadlineChanged: () => () => {},
        runAbortSignal: new AbortController().signal,
        isProbeSession: true,
        abortable: async <T>(promise: Promise<T>) => await promise,
        prePromptMessageCount: messages.length,
        nestedToolActivityState: createAttemptNestedToolActivityState(),
        cache: { retention: "long" },
        shouldFlushForContextEngine: false,
      } as unknown as Omit<SettleInput, "sessionManager">;

      function read(manager: SettleInput["sessionManager"]) {
        assert.equal(readLastCacheTtlTimestamp(manager, route, keepWarm), keepWarm.lastPingAt);
      }

      async function settle(sessionManager: SettleInput["sessionManager"]) {
        const result = await settleEmbeddedAttemptStream({ ...settlement, sessionManager });
        assert.equal(result.promptCache?.lastCacheTouchAt, keepWarm.lastPingAt);
        assert.equal(result.messagesSnapshot.length, messageCount);
      }

      for (let index = 0; index < 8; index++) {
        read(await open());
        await settle(await open());
      }

      async function sample(phase: string, allocate: boolean) {
        const managers = await Promise.all(Array.from({ length: attempts }, open));
        if (phase === "settle-detached") {
          for (const manager of managers) {
            manager.getEntries();
          }
        }
        gc!();
        const inspector = new Session();
        if (allocate) {
          await startCollectedHeapSampling(inspector, 512);
        }
        const wallMs: number[] = [];
        const startCpu = process.threadCpuUsage();
        for (const manager of managers) {
          const started = performance.now();
          if (phase === "owner-first") {
            read(manager);
          } else {
            await settle(manager);
          }
          wallMs.push(performance.now() - started);
        }
        const cpu = process.threadCpuUsage(startCpu);
        if (allocate) {
          const { profile } = await inspector.post("HeapProfiler.stopSampling");
          inspector.disconnect();
          return {
            phase,
            sampledBytes: sumSampledHeapBytes(profile.head),
            readerBytes: readBytes(profile.head),
          };
        }
        return { phase, cpuUs: cpu.user + cpu.system, wallMs };
      }

      const results = [];
      for (const allocate of [false, true]) {
        for (const phase of ["owner-first", "settle-first", "settle-detached"]) {
          results.push(await sample(phase, allocate));
        }
      }
      return { digest, results };
    },
    true,
  );
}

try {
  const config = { session: { maintenance: { maxDiskBytes: 100 * 1024 ** 3 } } };
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
  if (mode === "seed") {
    await seed();
  } else {
    const before = loadavg();
    const result = await measure();
    console.log(JSON.stringify({ attempts, messageCount, before, after: loadavg(), ...result }));
  }
} finally {
  await state.cleanup();
}
