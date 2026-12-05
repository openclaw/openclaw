import { expect, it } from "vitest";
import { CodexAppServerStartupError } from "./attempt-timeouts.js";
import { flattenSpecsWithNamespace } from "./dynamic-tools.test-support.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { isJsonObject } from "./protocol.js";
import type { CodexThreadStartParams } from "./protocol.js";
import {
  createCodexRuntimePlanFixture,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

const strict = "http://127.0.0.1:18411/strict/v1";
const permissive = "http://127.0.0.1:18411/permissive/v1";

it.each([
  { endpoint: strict, direct: true, timeout: false },
  { endpoint: permissive, direct: false, timeout: false },
  { endpoint: strict, direct: false, timeout: true },
])(
  "chooses declarations by endpoint $endpoint (probe timeout: $timeout)",
  async ({ endpoint, direct, timeout }) => {
    const params = createTestParams();
    params.modelId = "fixture-amber";
    params.provider = "openai";
    params.model = {
      ...params.model,
      id: params.modelId,
      provider: "openai",
      api: "openai-responses",
    };
    params.resolvedApiKey = "synthetic-platform-key";
    params.disableTools = false;
    setCodexTestModelSupportsTools(params, true);
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.runtimePlan.auth = {
      providerForAuth: "openai",
      authProfileProviderForAuth: "openai",
      modelRoute: {
        provider: "openai",
        modelId: params.modelId,
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authRequirement: "api-key",
        requestTransportOverrides: "none",
      },
    };
    setCodexTestToolFactory(params, () => [createRuntimeDynamicTool("color_card")]);
    let acquisitions = 0;
    const nativeCwd = "/native/workspace";
    const harness = createStartedThreadHarness(
      async (method, arg) => {
        if (method === "config/read") {
          // A host-local cwd would identify a different project on this native app-server.
          return {
            config: {
              model_provider: "local",
              model_providers: { local: { name: "Local", base_url: permissive } },
              openai_base_url: isJsonObject(arg) && arg.cwd === nativeCwd ? endpoint : permissive,
            },
            origins: {},
            layers: [],
          };
        }
        if (method === "account/read") {
          // Codex reports the daemon default's account even after a prepared API-key login.
          return { account: null, requiresOpenaiAuth: false };
        }
        return undefined;
      },
      {
        onStart: () => {
          if (++acquisitions === 1 && timeout) {
            throw new CodexAppServerStartupError("timed_out");
          }
        },
      },
    );
    const run = runCodexAppServerAttempt(params, {
      pluginConfig: {
        appServer: { remoteWorkspaceRoot: nativeCwd, directToolEndpoints: [strict] },
      },
    });
    await Promise.race([run, harness.waitForMethod("turn/start")]);
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    const start = harness.requests.find((r) => r.method === "thread/start")?.params as
      | CodexThreadStartParams
      | undefined;
    const feature = start?.config?.["features.code_mode"];
    expect(start?.modelProvider).toBe("openai");
    expect(start?.cwd).toBe(nativeCwd);
    expect(isJsonObject(feature) ? feature.enabled : feature).toBe(!direct);
    expect(start?.config?.["features.shell_tool"]).toBe(true);
    expect(
      start?.baseInstructions?.includes("Batch independent reads in one `functions.exec`"),
    ).toBe(!direct);
    const color = flattenSpecsWithNamespace(start?.dynamicTools ?? []).find(
      (tool) => tool.name === "color_card",
    );
    expect(color).toBeDefined();
    expect(color?.deferLoading === true).toBe(!direct);
    expect(harness.requests.some((r) => r.method === "model/list")).toBe(false);
  },
);
