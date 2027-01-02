import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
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
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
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

it("evaluates an agent-less condition as the agent its occurrence was admitted for", async () => {
  const workspaces = { main: state.path("main-workspace"), other: state.path("other-workspace") };
  config.agents = {
    ownership: "explicit",
    defaults: { ...config.agents?.defaults, systemAgent: { agentId: "main" } },
    entries: {
      main: { workspace: workspaces.main },
      other: { workspace: workspaces.other, model: "test/own" },
    },
  };
  setCurrentPluginMetadataSnapshot(
    loadPluginMetadataSnapshot({ config, workspaceDir: state.workspaceDir }),
    { config },
  );
  let model: unknown;
  const runtime = createCronScriptRuntime({
    config,
    runHeadless: (params) => {
      model = params.ctx.runtimeConfig?.agents?.defaults?.model;
      return executeProbe(params, true);
    },
  });
  const admitRequester = vi.fn(TEST_SCHEDULED_OCCURRENCE.admitRequester);
  const occurrence = { ...TEST_SCHEDULED_OCCURRENCE, agentId: "other", admitRequester };
  const job = { ...invocation("agentless"), agentId: undefined, occurrence };

  admitRequester.mockRejectedValueOnce(new Error("requester refused"));
  expect(await runtime.evaluateTrigger(job)).toMatchObject({
    error: expect.stringContaining("requester refused"),
  });
  const entered = createDeferred();
  const pending = createDeferred();
  const abort = new AbortController();
  admitRequester.mockImplementationOnce(async () => {
    entered.resolve();
    await pending.promise;
  });
  const cancelled = runtime.evaluateTrigger({ ...job, abortSignal: abort.signal });
  await entered.promise;
  abort.abort();
  expect(await cancelled).toMatchObject({ kind: "error", code: "aborted" });
  pending.resolve();
  expect(fs.existsSync(workspaces.other)).toBe(false);
  const ran = { agentId: "other", sessionKey: "agent:other:cron:agentless:trigger" };
  const fired = { kind: "evaluated", fire: true, state: { state: ran } };
  for (const owned of [{}, { sessionKey: "agent:other:main" }]) {
    expect(await runtime.evaluateTrigger({ ...job, ...owned })).toMatchObject(fired);
  }
  expect(admitRequester).toHaveBeenLastCalledWith({ agentId: "other" });
  expect(model).toBeUndefined();
  expect(await runtime.evaluateTrigger({ ...job, agentId: "other" })).toMatchObject(fired);
  expect(model).toEqual({ primary: "test/own" });
  const unselected = { kind: "error", error: expect.stringContaining("AGENT_SELECTION_REQUIRED") };
  for (const conflict of [
    { sessionKey: "agent:main:main" },
    { sessionTarget: "session:agent:main:main" as const },
  ]) {
    expect(await runtime.evaluateTrigger({ ...job, ...conflict })).toMatchObject(unselected);
  }
  expect(await runtime.executePayload(job)).toMatchObject(unselected);
  expect(fs.existsSync(workspaces.main)).toBe(false);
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
