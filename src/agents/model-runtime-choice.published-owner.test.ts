// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelApi } from "../config/model-config-vocabulary.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { registerAgentHarness } from "./harness/registry.js";
import { prepareModelChoice } from "./model-runtime-choice.js";
import { PreparedModelCatalogConfigReplacedError } from "./prepared-model-catalog.errors.js";
import { withPreparedModelCatalogOwner } from "./prepared-model-catalog.js";
import {
  acquireAgentRunPreparedModelRuntime,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";
import { resolveSpawnBillingRoute } from "./subagents/spawn/subagent-spawn-billing-route.js";

const fixture = usePreparedModelRuntimeHarness(
  { label: "model-choice-published-owner" },
  clearRuntimeConfigSnapshot,
);
const { mocks } = fixture;

function config(
  enabled: boolean,
  maxTokens = 4096,
  api: ModelApi = "openai-responses",
): OpenClawConfig {
  return {
    hooks: { internal: { entries: { "session-memory": { enabled } } } },
    models: {
      providers: {
        custom: {
          api,
          baseUrl: "https://custom.example/v1",
          models: [
            {
              id: "model",
              name: "Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens,
            },
          ],
        },
      },
    },
  };
}

describe("sessions_spawn published model owner", () => {
  beforeEach(() => {
    mocks.configuredAgentIds = ["default", "worker"];
    // Model resolution reads the auth-bound registry fork, so keep its lookup surface.
    mocks.modelRegistry.fork.mockImplementation((authStorage) =>
      Object.assign(Object.create(mocks.modelRegistry), { authStorage }),
    );
  });
  afterEach(resetPluginRuntimeStateForTest);

  it("verifies a non-default agent's spawn model against its published owner after a runtime config republish", async () => {
    const agentId = "worker";
    const published = config(true);
    setRuntimeConfigSnapshot(published, published);
    await refreshPreparedModelRuntimeSnapshots(published, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });

    // A reload republishes runtime config without advancing the owner's config generation.
    const current = config(false, 8192, "openai-completions");
    setRuntimeConfigSnapshot(current, current);

    await expect(
      withPreparedModelCatalogOwner({ config: current, agentId, readOnly: true }, (owner) => owner),
    ).rejects.toBeInstanceOf(PreparedModelCatalogConfigReplacedError);

    {
      await using lease = await acquireAgentRunPreparedModelRuntime({
        config: current,
        agentId,
        agentDir: fixture.state.agentDir(agentId),
      });
      expect(lease.snapshot.config).toBe(published);
    }

    await expect(
      prepareModelChoice({ raw: "custom/model", source: "override", cfg: current, agentId }),
    ).resolves.toMatchObject({
      kind: "resolved",
      ref: { provider: "custom", model: "model" },
      model: { provider: "custom", id: "model", api: "openai-responses", maxTokens: 4096 },
    });

    // Only the published owner carries the transport this harness selects.
    setActivePluginRegistry(createEmptyPluginRegistry(), "published-owner-test", "default");
    registerAgentHarness({
      id: "responses-native",
      label: "Responses fixture",
      autoSelection: { providerIds: ["custom"] },
      supports: (ctx) =>
        ctx.modelProvider?.api === "openai-responses"
          ? { supported: true, priority: 100 }
          : { supported: false },
      async runAttempt() {
        throw new Error("receipt projection must not start a turn");
      },
    });
    await expect(
      resolveSpawnBillingRoute({ cfg: current, agentId, provider: "custom", model: "model" }),
    ).resolves.toEqual({
      resolvedRuntime: "responses-native",
      resolvedAuth: "api-key",
      resolvedAuthProfile: "custom:default",
    });
  });
});
