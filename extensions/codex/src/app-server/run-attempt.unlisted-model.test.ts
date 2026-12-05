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
import { createCodexTestOAuthProfile } from "./test-support.js";

setupRunAttemptTestHooks();

const strict = "http://127.0.0.1:18411/strict/v1";
const permissive = "http://127.0.0.1:18411/permissive/v1";

it.each([
  { endpoint: strict, direct: true, auth: "platform" },
  { endpoint: permissive, direct: false, auth: "platform" },
  { endpoint: strict, direct: false, auth: "platform", timeout: true },
  { endpoint: strict, direct: true, auth: "env_key" },
  { endpoint: strict, direct: true, auth: "experimental_bearer_token" },
  { endpoint: strict, direct: false, auth: "profile" },
])(
  "chooses declarations by endpoint $endpoint and auth $auth (probe timeout: $timeout)",
  async ({ endpoint, direct, auth, timeout }) => {
    const forwarded = auth !== "platform";
    const params = createTestParams();
    params.modelId = "fixture-amber";
    params.provider = "openai";
    const api = forwarded ? "openai-chatgpt-responses" : "openai-responses";
    params.model = {
      ...params.model,
      id: params.modelId,
      provider: "openai",
      api,
    };
    const profileId = "openai:fixture";
    if (forwarded) {
      params.authProfileStore.profiles[profileId] = {
        type: "token",
        provider: "openai",
        token: createCodexTestOAuthProfile("fixture-account").access,
      };
    } else {
      params.resolvedApiKey = "synthetic-platform-key";
    }
    params.disableTools = false;
    setCodexTestModelSupportsTools(params, true);
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.runtimePlan.auth = {
      providerForAuth: "openai",
      authProfileProviderForAuth: "openai",
      ...(forwarded ? { forwardedAuthProfileId: profileId } : {}),
      modelRoute: {
        provider: "openai",
        modelId: params.modelId,
        api,
        baseUrl: forwarded ? "https://chatgpt.com/backend-api/codex" : "https://api.openai.com/v1",
        authRequirement: forwarded ? "subscription" : "api-key",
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
              model_providers: {
                local: {
                  name: "Local",
                  base_url: forwarded ? endpoint : permissive,
                  requires_openai_auth: forwarded,
                  env_key: auth === "env_key" ? "FIXTURE_BEARER" : null,
                  experimental_bearer_token:
                    auth === "experimental_bearer_token" ? "synthetic" : null,
                },
              },
              openai_base_url: isJsonObject(arg) && arg.cwd === nativeCwd ? endpoint : permissive,
            },
            origins:
              auth === "experimental_bearer_token"
                ? {
                    "model_providers.local.experimental_bearer_token": {
                      name: { type: "sessionFlags" },
                      version: "fixture",
                    },
                  }
                : {},
            layers: [],
          };
        }
        if (method === "account/read") {
          // Codex reports the daemon default's account even after a prepared API-key login.
          return forwarded
            ? { account: { type: "chatgpt", planType: "plus" }, requiresOpenaiAuth: true }
            : { account: null, requiresOpenaiAuth: false };
        }
        return undefined;
      },
      {
        onStart: (_profile, _agentDir, options) => {
          if (forwarded) {
            const prepared = options?.preparedAuth;
            expect(prepared?.kind === "profile" && prepared.snapshot?.loginParams.type).toBe(
              "chatgptAuthTokens",
            );
          }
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
    expect(start?.modelProvider).toBe(forwarded ? undefined : "openai");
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
