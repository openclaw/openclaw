import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import type { CodeModeHeadlessResult } from "../agents/code-mode.js";
import { loadPreparedInboundPluginRegistry } from "../agents/prepared-model-runtime.inbound-registry.js";
import { prepareOwnedPluginLoadContext } from "../agents/prepared-model-runtime.plugin-context.js";
import { ToolSearchRuntime } from "../agents/tool-search-runtime.js";
import { resolveToolSearchConfig } from "../agents/tool-search.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createScheduledGatewayRunner } from "../gateway/scheduled-run-gateway-context.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  clearPluginLoaderCache,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { waitForPluginCacheRetirement } from "../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createPluginRegistryOwner } from "../plugins/runtime.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { recordAgentDatabaseAdmissions } from "../state/agent-database-admission.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { failedScheduledExecution } from "./scheduled-occurrence.js";
import {
  TEST_SCHEDULED_EXECUTION,
  TEST_SCHEDULED_OCCURRENCE,
} from "./scheduled-occurrence.test-support.js";
import { createCronScriptRuntimeFixture as createCronScriptRuntime } from "./trigger-script.test-helpers.js";

type HeadlessParams = Parameters<
  NonNullable<Parameters<typeof createCronScriptRuntime>[0]["runHeadless"]>
>[0];
type Runtime = ReturnType<typeof createCronScriptRuntime>;

const invocation = (jobId: string, agentId = "main", toolsAllow = ["*"]) => ({
  jobId,
  agentId,
  toolsAllow,
  script: "return {}",
  state: null,
});
const expectPayload = (result: ReturnType<Runtime["executePayload"]>, state: unknown) =>
  expect(result).resolves.toMatchObject({ kind: "completed", state });

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
let config: OpenClawConfig;

beforeEach(async () => {
  state = await createOpenClawTestState({
    prefix: "openclaw-cron-preparation-",
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
  });
  const dir = state.path("plugin");
  for (const artifact of ["source", "built"]) {
    const body = `module.exports = {
      id: "cold-probe",
      register(api) {
        if (api.registrationMode !== "full" && api.registrationMode !== "tool-discovery") return;
        const generation = api.pluginConfig?.generation ?? 1;
        api.registerTool((ctx) => {
          let calls = 0;
          return {
            name: "cold_probe", label: "Cold probe", description: "Fixture preparation probe",
            parameters: { type: "object", properties: {} },
            async execute() {
              return { content: [], details: { artifact: ${JSON.stringify(artifact)}, generation, calls: ++calls, agentId: ctx.agentId, sessionKey: ctx.sessionKey } };
            }
          };
        }, { names: ["cold_probe"] });
      }
    };`;
    writePlugin({
      id: "cold-probe",
      dir: artifact === "source" ? dir : path.join(dir, "dist"),
      filename: artifact === "source" ? "index.ts" : "index.js",
      body,
    });
  }
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "cold-probe", openclaw: { extensions: ["./index.ts"] } }),
  );
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({
      id: "cold-probe",
      configSchema: { type: "object", properties: { generation: { type: "integer" } } },
      contracts: { tools: ["cold_probe"] },
    }),
  );
  config = {
    agents: {
      defaults: { workspace: state.workspaceDir, skipBootstrap: true },
      entries: {
        main: { workspace: state.workspaceDir },
        other: { workspace: state.path("other-workspace") },
      },
    },
    plugins: {
      allow: ["cold-probe"],
      load: { paths: [path.join(dir, "index.ts")] },
      slots: { memory: "none" },
      entries: { "cold-probe": { enabled: true } },
    },
  };
});

afterEach(async () => {
  vi.useRealTimers();
  clearRuntimeConfigSnapshot();
  clearPluginLoaderCache();
  clearPluginMetadataLifecycleCaches();
  await expect(waitForPluginCacheRetirement()).resolves.toMatchObject({ failures: [] });
  await state?.cleanup();
});

afterAll(cleanupPluginLoaderFixturesForTest);

async function executeProbe({ ctx }: HeadlessParams, condition = false) {
  const tool = ctx.catalogRef?.current?.entries.find(
    (entry) => entry.tool.name === "cold_probe",
  )?.tool;
  const runtime = new ToolSearchRuntime(ctx, resolveToolSearchConfig(ctx.runtimeConfig), {
    prepareInput: true,
    validateInput: true,
  });
  const result = tool ? await runtime.callValue("cold_probe", {}) : null;
  return {
    status: "completed",
    value: condition ? { fire: true, state: { state: result } } : { state: result },
    output: [],
    toolCallCount: tool ? 1 : 0,
  } satisfies CodeModeHeadlessResult;
}

it("borrows the current Gateway plugins for detached conditions before and after reload", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const loadGateway = async (cfg: OpenClawConfig) => {
    const input = { config: cfg, workspaceDir: state.workspaceDir };
    const metadata = loadPluginMetadataSnapshot(input);
    setCurrentPluginMetadataSnapshot(metadata, { config: cfg });
    const registry = await loadAndActivateRootPluginRegistry({
      ...input,
      manifestRegistry: metadata.manifestRegistry,
      discovery: metadata.discovery,
      runtimeOptions: { allowGatewaySubagentBinding: true },
      preferBuiltPluginArtifacts: true,
      cache: false,
      throwOnLoadError: true,
    });
    prepareOwnedPluginLoadContext(input, process.env, registry, metadata, true);
    return registry;
  };
  const owner = createPluginRegistryOwner(await loadGateway(config), state.workspaceDir);
  const runScheduled = createScheduledGatewayRunner(undefined, () => owner.registry);
  const createRuntime = (cfg: OpenClawConfig) =>
    createCronScriptRuntime({
      config: cfg,
      loadPluginRegistry: loadPreparedInboundPluginRegistry,
      runHeadless: (params) => executeProbe(params, true),
    });
  const expectGeneration = (runtime: Runtime, generation: number) =>
    expect(
      runInDetachedAsyncContext(() =>
        runScheduled(() =>
          runtime.evaluateTrigger({
            ...invocation("detached-condition", "main", ["cold_probe"]),
            script: "return { fire: true }",
          }),
        ),
      ),
    ).resolves.toMatchObject({
      kind: "evaluated",
      fire: true,
      state: { state: { artifact: "built", generation, calls: 1 } },
    });
  try {
    const runtime = createRuntime(config);
    await expectGeneration(runtime, 1);

    const nextConfig: OpenClawConfig = {
      ...config,
      plugins: {
        ...config.plugins,
        entries: { "cold-probe": { enabled: true, config: { generation: 2 } } },
      },
    };
    owner.publish(await loadGateway(nextConfig));
    setRuntimeConfigSnapshot(nextConfig, config);
    for (const nextRuntime of [runtime, createRuntime(nextConfig)]) {
      await expectGeneration(nextRuntime, 2);
    }
  } finally {
    await owner.close();
  }
});

it("runs agent-less conditions and scripts as the system agent unless the session names another", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const workspaces = { main: state.path("main-workspace"), other: state.path("other-workspace") };
  config.agents = {
    ownership: "explicit",
    defaults: { ...config.agents?.defaults, systemAgent: { agentId: "other" } },
    entries: {
      main: { workspace: workspaces.main },
      other: { workspace: workspaces.other, model: "test/own" },
    },
  };
  setCurrentPluginMetadataSnapshot(
    loadPluginMetadataSnapshot({ config, workspaceDir: state.workspaceDir }),
    { config },
  );
  let condition = true;
  let model: unknown;
  const runtime = createCronScriptRuntime({
    config,
    runHeadless: (params) => {
      model = params.ctx.runtimeConfig?.agents?.defaults?.model;
      return executeProbe(params, condition);
    },
  });
  const job = { ...invocation("agentless"), agentId: undefined };
  type Overrides = Partial<Parameters<Runtime["evaluateTrigger"]>[0]>;
  const evaluate = async (overrides: Overrides) => {
    condition = true;
    return await runtime.evaluateTrigger({ ...job, ...overrides });
  };
  const run = async (overrides: Overrides) => {
    const evaluated = await evaluate(overrides);
    condition = false;
    return [evaluated, await runtime.executePayload({ ...job, ...overrides })];
  };
  const refusal = (error: string) => ({ kind: "error", error: expect.stringContaining(error) });
  const expectConflictsRefused = async () => {
    const refused = refusal("AGENT_SELECTION_REQUIRED");
    expect(await run({ sessionKey: "agent:main:main" })).toMatchObject([refused, refused]);
    expect(await evaluate({ sessionTarget: "session:agent:main:main" })).toMatchObject(refused);
  };

  await expectConflictsRefused();
  const ran = { agentId: "other", sessionKey: "agent:other:cron:agentless:trigger" };
  const { result } = TEST_SCHEDULED_EXECUTION;
  assert(result.status === "ready");
  const { resources } = result.facts;
  const sandbox = { required: true, basis: ["creator-role" as const] };
  const sandboxed = { ...result.facts, resources: { ...resources, sandbox } };
  for (const [minted, error] of [
    [failedScheduledExecution("requester refused"), "requester refused"],
    [
      { ...TEST_SCHEDULED_EXECUTION, result: { ...result, facts: sandboxed } },
      "authorize this script",
    ],
  ] as const) {
    const releaseRefused = vi.fn();
    const mint = vi.fn(async () => ({ ...minted, release: releaseRefused }));
    const denied = refusal(error);
    expect(await run({ occurrence: { ...TEST_SCHEDULED_OCCURRENCE, mint } })).toMatchObject([
      denied,
      denied,
    ]);
    const admittedAs = [
      { agentId: "other", runSessionKey: ran.sessionKey, beforePreparation: true },
    ];
    expect(mint.mock.calls).toMatchObject([admittedAs, admittedAs]);
    expect(releaseRefused).toHaveBeenCalledTimes(2);
  }
  const release = vi.fn();
  const held = { ...TEST_SCHEDULED_EXECUTION, release };
  const abort = new AbortController();
  const entered = createDeferred();
  const admission = createDeferred<typeof held>();
  const cancelled = evaluate({
    abortSignal: abort.signal,
    occurrence: {
      ...TEST_SCHEDULED_OCCURRENCE,
      mint: async () => {
        entered.resolve();
        return await admission.promise;
      },
    },
  });
  await entered.promise;
  abort.abort();
  expect(await cancelled).toMatchObject({ kind: "error", code: "aborted" });
  expect(release).not.toHaveBeenCalled();
  admission.resolve(held);
  await nextEventLoopTurn();
  expect(release).toHaveBeenCalledOnce();
  const unprepared = createCronScriptRuntime({
    config,
    prepareRuntime: async () => {
      throw new Error("preparation failed");
    },
  });
  expect(
    await unprepared.evaluateTrigger({
      ...job,
      occurrence: { ...TEST_SCHEDULED_OCCURRENCE, mint: async () => held },
    }),
  ).toMatchObject(refusal("preparation failed"));
  expect(release).toHaveBeenCalledTimes(2);
  expect(Object.values(workspaces).filter((dir) => fs.existsSync(dir))).toEqual([]);
  const tightened = vi
    .fn<typeof TEST_SCHEDULED_OCCURRENCE.mint>()
    .mockResolvedValueOnce(held)
    .mockResolvedValueOnce({ ...held, result: { ...result, facts: sandboxed } });
  expect(
    await evaluate({ occurrence: { ...TEST_SCHEDULED_OCCURRENCE, mint: tightened } }),
  ).toMatchObject(refusal("authorize this script"));
  expect(release).toHaveBeenCalledTimes(4);

  const fired = { kind: "evaluated", fire: true, state: { state: ran } };
  for (const overrides of [{}, { sessionKey: "agent:other:main" }]) {
    expect(await run(overrides)).toMatchObject([fired, { kind: "completed", state: ran }]);
  }
  expect(fs.existsSync(workspaces.other)).toBe(true);
  const releaseRan = vi.fn();
  const mint = vi.fn(async () => ({ ...TEST_SCHEDULED_EXECUTION, release: releaseRan }));
  expect(
    await evaluate({
      sessionTarget: "session:agent:other:main",
      occurrence: { ...TEST_SCHEDULED_OCCURRENCE, mint },
    }),
  ).toMatchObject(fired);
  expect(mint).toHaveBeenCalledTimes(2);
  expect(mint.mock.calls).toMatchObject([
    [{ beforePreparation: true }],
    [expect.not.objectContaining({ beforePreparation: true })],
  ]);
  expect(releaseRan).toHaveBeenCalledTimes(2);
  await expectConflictsRefused();
  expect(fs.existsSync(workspaces.main)).toBe(false);
  expect(model).toBeUndefined();
  const own = { primary: "test/own" };
  expect(
    await evaluate({ agentId: "other", occurrence: { ...TEST_SCHEDULED_OCCURRENCE, mint } }),
  ).toMatchObject(fired);
  expect(releaseRan).toHaveBeenCalledTimes(3);
  expect(model).toEqual(own);
  model = undefined;
  condition = false;
  await expectPayload(runtime.executePayload({ ...job, agentId: "other" }), ran);
  expect(model).toEqual(own);
  const admitted = { agentId: "main", sessionKey: "agent:main:cron:agentless:trigger" };
  expect(
    await run({ occurrence: { ...TEST_SCHEDULED_OCCURRENCE, agentId: "main" } }),
  ).toMatchObject([
    { kind: "evaluated", state: { state: admitted } },
    { kind: "completed", state: admitted },
  ]);
  const gone = refusal("cron job agent is unavailable: gone");
  expect(
    await run({ occurrence: { ...TEST_SCHEDULED_OCCURRENCE, agentId: "gone" } }),
  ).toMatchObject([gone, gone]);
  const admitRecorded = vi.fn(TEST_SCHEDULED_OCCURRENCE.mint);
  const recorded = (agentId: string, admittedAs = "main") => ({
    occurrence: { ...TEST_SCHEDULED_OCCURRENCE, agentId: admittedAs, mint: admitRecorded },
    deliveryAttemptFence: {
      assertCurrent() {},
      beforeAttempt: async () => {},
      standingGrantAuthority: {
        context: captureOpenClawStateWorkerContext(),
        handle: {
          agentId,
          configRevision: "r1",
          jobId: "agentless",
          ownerPid: process.pid,
          ownerStartTime: 0,
          receiptId: "receipt",
          startedAtMs: 0,
          storeKey: "store",
        },
        assertCurrent() {},
      },
    },
  });
  expect(await run(recorded("main"))).toMatchObject([
    { kind: "evaluated", state: { state: admitted } },
    { kind: "completed", state: admitted },
  ]);
  const retired = refusal("cron delivery owner retired");
  admitRecorded.mockClear();
  expect(await run(recorded("other"))).toMatchObject([retired, retired]);
  expect(admitRecorded).not.toHaveBeenCalled();
  expect(
    await evaluate({ ...recorded("main", "other"), sessionKey: "agent:main:main" }),
  ).toMatchObject(refusal("AGENT_SELECTION_REQUIRED"));
  const heldDatabase = { agentId: "main", paths: [], reason: "main is held", repairHint: "wait" };
  recordAgentDatabaseAdmissions([{ ...heldDatabase, code: "agent-database-held" }]);
  try {
    const refused = refusal("main is held");
    expect(await run(recorded("main"))).toMatchObject([refused, refused]);
    expect(admitRecorded).not.toHaveBeenCalled();
  } finally {
    recordAgentDatabaseAdmissions([]);
  }
});

it.each(["gateway", "standalone"] as const)(
  "preserves %s artifact selection through both real preparation loads",
  async (owner) => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const metadataSnapshot = loadPluginMetadataSnapshot({
      config,
      workspaceDir: state.workspaceDir,
    });
    setCurrentPluginMetadataSnapshot(metadataSnapshot, { config });
    const runtime = createCronScriptRuntime({
      config,
      ...(owner === "gateway" ? { loadPluginRegistry: loadPreparedInboundPluginRegistry } : {}),
      runHeadless: executeProbe,
    });
    const artifact = owner === "gateway" ? "built" : "source";
    const run = (jobId: string, agentId = "main", toolsAllow = ["*"]) =>
      runtime.executePayload(invocation(jobId, agentId, toolsAllow));
    for (const [jobId, agentId] of [
      ["first", "main"],
      ["first", "main"],
      ["second", "main"],
      ["first", "other"],
    ] as const) {
      await expectPayload(run(jobId, agentId), {
        artifact,
        calls: 1,
        agentId,
        sessionKey: `agent:${agentId}:cron:${jobId}:trigger`,
      });
    }
    await expectPayload(run("first", "other", []), null);
    await expectPayload(run("first", "other", ["cold_probe"]), { calls: 1 });
    const nextConfig = structuredClone(config);
    nextConfig.tools = { deny: ["cold_probe"] };
    setRuntimeConfigSnapshot(nextConfig, config);
    await expectPayload(run("first", "other", ["cold_probe"]), null);
  },
);
