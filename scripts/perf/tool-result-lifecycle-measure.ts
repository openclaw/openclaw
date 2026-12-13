/**
 * Synthetic native results through Code Mode, embedded tool lifecycle, and SQLite.
 * OPENCLAW_STATE_DIR=/absolute/new/state node --expose-gc --import ./scripts/tsx.mjs
 *   scripts/perf/tool-result-lifecycle-measure.ts all 12
 * Run from the pinned parent and candidate with different empty state paths.
 * Only the catalog result and the model-facing Code Mode script are synthetic.
 * “all” runs unprofiled CPU and separate collected-allocation sampling at both sizes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { isAbsolute } from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { disposeAllCodeModeRuns } from "../../src/agents/code-mode-state.js";
import { applyCodeModeCatalog, createCodeModeTools } from "../../src/agents/code-mode.js";
import { createAttemptNestedToolActivityState } from "../../src/agents/embedded-agent-runner/run/attempt-nested-tool-activity.js";
import { createSubscribedToolSearchExecutor } from "../../src/agents/embedded-agent-runner/run/attempt-tool-search-executor.js";
import { subscribeEmbeddedAgentSession } from "../../src/agents/embedded-agent-subscribe.js";
import { Agent } from "../../src/agents/runtime/index.js";
import { guardSessionManager } from "../../src/agents/session-tool-result-guard-wrapper.js";
import { AgentSession } from "../../src/agents/sessions/agent-session.js";
import { AuthStorage } from "../../src/agents/sessions/auth-storage.js";
import { ModelRegistry } from "../../src/agents/sessions/model-registry.js";
import { DefaultResourceLoader } from "../../src/agents/sessions/resource-loader.js";
import { SessionManager } from "../../src/agents/sessions/session-manager.js";
import { SettingsManager } from "../../src/agents/sessions/settings-manager.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
} from "../../src/agents/tool-search.js";
import { jsonResult } from "../../src/agents/tools/tool-results.js";
import { resolveDefaultSessionStorePath } from "../../src/config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../src/config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db.js";
import { loadSqliteTrajectoryRuntimeEvents } from "../../src/trajectory/runtime-store.sqlite.js";
import { createTrajectoryRuntimeRecorder } from "../../src/trajectory/runtime.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const size = process.argv[2] ?? "all";
assert(["all", "1", "5"].includes(size), "The payload size must be 1, 5, or all");
const sizes = size === "all" ? [1, 5] : [Number(size)];
const iterations = Number(process.argv[3] ?? 12);
const cpuProfilePath = process.env.OPENCLAW_BENCH_TOOL_RESULT_CPU_PROFILE;
const allocations = size === "all" ? [false, true] : [process.argv.includes("--allocation")];
const stateDir = process.env.OPENCLAW_STATE_DIR;
assert(
  stateDir && isAbsolute(stateDir) && !existsSync(stateDir),
  "Use a new absolute synthetic state directory",
);
assert(Number.isInteger(iterations) && iterations > 0 && iterations <= 40);
assert(global.gc, "Run with --expose-gc");
try {
  for (const mib of sizes) {
    for (const allocation of allocations) {
      await runCase(mib, allocation);
    }
  }
} finally {
  await closeOpenClawAgentDatabasesAsync();
}

async function runCase(mib: number, allocation: boolean) {
  const config = {
    tools: { codeMode: { enabled: true, executor: "node" as const, timeoutMs: 30_000 } },
  };
  const testId = `fixture-${mib}-${Number(allocation)}`;
  const sessionKey = `agent:main:${testId}`;
  const runId = testId;
  const sessionId = testId;
  const target = {
    agentId: "main",
    sessionId,
    sessionKey,
    storePath: resolveDefaultSessionStorePath("main"),
  };
  await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
  const manager = await SessionManager.openAsync(target);
  await manager.appendMessageAsync({ role: "user", content: "Read fixture", timestamp: 1 });
  guardSessionManager(manager, { config, runId, sessionKey });
  const recorder = await createTrajectoryRuntimeRecorder({
    env: { ...process.env, OPENCLAW_TRAJECTORY: "1" },
    sessionId,
    sessionKey,
    runId,
    sessionTarget: target,
  });
  assert(recorder);
  const cwd = manager.getCwd();
  const session = new AgentSession({
    agent: new Agent(),
    systemPrompt: "Read the synthetic history fixture",
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory(),
    cwd,
    resourceLoader: new DefaultResourceLoader({ cwd, agentDir: cwd }),
    modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
    allowedToolNames: [],
  });
  const subscription = subscribeEmbeddedAgentSession({
    session,
    config,
    trajectoryRecorder: recorder,
    runId,
    sessionId,
    sessionKey,
  });
  const controller = new AbortController();
  const ctx = {
    config,
    runtimeConfig: config,
    runId,
    sessionId,
    sessionKey,
    catalogRef: createToolSearchCatalogRef(),
    abortSignal: controller.signal,
    executeTool: createSubscribedToolSearchExecutor({
      attempt: { runId, sessionKey },
      runSignal: controller.signal,
      sessionManager: manager,
      subscription,
      isCurrent: () => true,
      isReplaySafeTool: () => true,
      nestedToolActivityState: createAttemptNestedToolActivityState(),
    }),
  };
  const expectedBytes = mib * 1024 ** 2;
  const entries = Array.from({ length: 512 * mib }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    content: [
      {
        type: "text",
        text: `row ${index}: ` + 'Synthetic history line with quotes " and slash \\. '.repeat(39),
      },
    ],
    usage: { output: index, input: index * 2 },
    timestamp: index + 1,
  }));
  const fixture = { sessionKey, messages: entries, marker: "end" };
  const fixtureText = JSON.stringify(fixture);
  assert(
    Math.abs(Buffer.byteLength(fixtureText) / expectedBytes - 1) < 0.1,
    `Unexpected fixture size: ${Buffer.byteLength(fixtureText)} bytes`,
  );
  const { tools } = applyCodeModeCatalog({
    ...ctx,
    tools: [
      ...createCodeModeTools(ctx),
      {
        name: "fixture_history",
        label: "Fixture history",
        description: "Read a synthetic history page",
        parameters: Type.Object({}),
        execute: async () => jsonResult(JSON.parse(fixtureText)),
      },
    ],
  });
  const exec = tools.find((tool) => tool.name === "exec");
  assert(exec);

  const modelBytes: string[] = [];
  const run = async (index: number) => {
    const result = await exec.execute(
      `lane2806-${index}`,
      {
        code: "const v = await fixture_history({}); return { count: v.messages.length, last: v.messages.at(-1).content[0].text.slice(0, 32), marker: v.marker };",
        awaitResults: true,
      },
      controller.signal,
    );
    const details = asOptionalRecord(result.details);
    assert.equal(details?.status, "completed", JSON.stringify(result).slice(0, 800));
    const visible = result.content.find((part) => part.type === "text")?.text;
    assert(visible !== undefined && visible.includes('"marker":"end"'), "Missing fixture marker");
    assert(visible.match(/"counterScope":"[a-f0-9]{24}"/));
    modelBytes.push(visible.replace(/"counterScope":"[a-f0-9]{24}"/, '"counterScope":"fixture"'));
  };
  for (let n = 0; n < 5; n++) {
    await run(n);
  }
  await recorder.flush();
  modelBytes.length = 0;
  global.gc?.();
  const profiler = new Session();
  if (allocation) {
    await startCollectedHeapSampling(profiler, 32_768);
  }
  if (cpuProfilePath) {
    assert(!allocation && sizes.length === 1);
    profiler.connect();
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.setSamplingInterval", { interval: 250 });
    await profiler.post("Profiler.start");
  }
  const cpuStart = process.threadCpuUsage();
  const begin = performance.now();
  for (let n = 0; n < iterations; n++) {
    await run(n + 5);
  }
  await recorder.flush();
  const cpu = process.threadCpuUsage(cpuStart);
  const wallMs = performance.now() - begin;
  if (cpuProfilePath) {
    const { profile } = await profiler.post("Profiler.stop");
    profiler.disconnect();
    writeFileSync(cpuProfilePath, JSON.stringify(profile));
  }
  const sampled = allocation
    ? (await profiler.post("HeapProfiler.stopSampling")).profile
    : undefined;
  if (sampled) {
    profiler.disconnect();
  }
  const nested = manager.getEntries().flatMap((entry) => {
    if (entry.type !== "message" || entry.message.role !== "custom") {
      return [];
    }
    const details = asOptionalRecord(entry.message.details);
    return details ? [details.result] : [];
  });
  const events = await loadSqliteTrajectoryRuntimeEvents(target);
  const results = events.filter((entry) => entry.type === "tool.result");
  assert.equal(nested.length, iterations + 5);
  assert.equal(results.length, iterations + 5);
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const profileRows: [string, number][] = [];
  function collect(node: NonNullable<typeof sampled>["head"], parents: string[]) {
    const stack = [node.callFrame.functionName, ...parents];
    if (node.selfSize) {
      profileRows.push([stack.slice(0, 12).join(" <= "), node.selfSize]);
    }
    for (const child of node.children) {
      collect(child, stack);
    }
  }
  if (sampled) {
    collect(sampled.head, []);
  }
  console.log(
    JSON.stringify({
      fixtureBytes: Buffer.byteLength(fixtureText),
      iterations,
      load: loadavg(),
      mainCpuUsPerResult: (cpu.user + cpu.system) / iterations,
      wallMsPerResult: wallMs / iterations,
      sampledBytesPerResult: sampled && sumSampledHeapBytes(sampled.head) / iterations,
      modelHash: hash(modelBytes),
      transcriptHash: hash(nested),
      trajectoryHash: hash(results.map(({ data }) => data)),
      profile: profileRows.toSorted((a, b) => b[1] - a[1]).slice(0, 25),
    }),
  );
  clearToolSearchCatalog(ctx);
  subscription.unsubscribe();
  session.dispose();
  await disposeAllCodeModeRuns();
}
