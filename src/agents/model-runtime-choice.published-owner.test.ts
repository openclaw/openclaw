// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareModelChoice } from "./model-runtime-choice.js";
import { PreparedModelCatalogConfigReplacedError } from "./prepared-model-catalog.errors.js";
import { withPreparedModelCatalogOwner } from "./prepared-model-catalog.js";
import {
  acquireAgentRunPreparedModelRuntime,
  getPreparedModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";

const fixture = usePreparedModelRuntimeHarness(
  { label: "model-choice-published-owner" },
  clearRuntimeConfigSnapshot,
);
const { mocks } = fixture;

function config(enabled: boolean): OpenClawConfig {
  return {
    hooks: { internal: { entries: { "session-memory": { enabled } } } },
    models: {
      providers: {
        custom: {
          api: "openai-completions",
          baseUrl: "https://custom.example/v1",
          models: [
            {
              id: "model",
              name: "Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  };
}

const choiceRequest = { raw: "custom/model", source: "override" as const };

describe("prepareModelChoice published owner", () => {
  beforeEach(() => {
    mocks.configuredAgentIds = ["default", "atlas"];
    // Model resolution reads the auth-bound registry fork, so keep its lookup surface.
    mocks.modelRegistry.fork.mockImplementation((authStorage) =>
      Object.assign(Object.create(mocks.modelRegistry), { authStorage }),
    );
  });

  it.each(["default", "atlas"])(
    "verifies a %s model against the published owner after a runtime config republish",
    async (agentId) => {
      const published = config(true);
      setRuntimeConfigSnapshot(published, published);
      await refreshPreparedModelRuntimeSnapshots(published, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });
      const expected = await prepareModelChoice({ ...choiceRequest, cfg: published, agentId });
      expect(expected).toMatchObject({
        kind: "resolved",
        ref: { provider: "custom", model: "model" },
      });

      // Republish runtime config without advancing owners, as a reload can leave an owner on
      // its prior config generation while agent-run admission still serves it.
      const current = config(false);
      setRuntimeConfigSnapshot(current, current);
      const owner = getPreparedModelRuntimeSnapshot({
        config: published,
        agentId,
        agentDir: fixture.state.agentDir(agentId),
      });
      expect(owner?.config).toBe(published);
      expect(getRuntimeConfigSnapshot()).toBe(current);

      // Exact readers still refuse the owner built from the replaced config.
      await expect(
        withPreparedModelCatalogOwner(
          { config: current, agentId, readOnly: true },
          (snapshot) => snapshot,
        ),
      ).rejects.toBeInstanceOf(PreparedModelCatalogConfigReplacedError);

      // Agent-run admission keeps serving the published owner for the current config.
      {
        await using lease = await acquireAgentRunPreparedModelRuntime({
          config: current,
          agentId,
          agentDir: fixture.state.agentDir(agentId),
        });
        expect(lease.snapshot.config).toBe(published);
      }

      // Spawn verification reads the owner the admitted child run will use.
      await expect(
        prepareModelChoice({ ...choiceRequest, cfg: current, agentId }),
      ).resolves.toEqual(expected);
    },
  );
});
