import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { model as makeCatalogModel } from "../model-catalog-fixtures.test-support.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.types.js";
import { createEmptyPreparedModelRuntimeFixture } from "./model.fixture.test-support.js";
import { expectUnknownModelErrorResult } from "./model.forward-compat.test-support.js";
import { createEmptyAgentDiscoveryStores, resolveModelAsync } from "./model.js";

const config: OpenClawConfig = {
  models: {
    providers: {
      "kept-provider": {
        api: "openai-completions",
        baseUrl: "https://kept.example.test/v1",
        models: [makeCatalogModel("one", "One")],
      },
    },
  },
};

async function resolveMissingModel(
  provider: string,
  overrides: Partial<PreparedModelRuntimeSnapshot> = {},
) {
  const stores = createEmptyAgentDiscoveryStores();
  const agentDir = join(tmpdir(), "unknown-provider-fixture");
  const preparedModelRuntime: PreparedModelRuntimeSnapshot = {
    ...createEmptyPreparedModelRuntimeFixture({
      agentDir,
      config,
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [{ id: "plugin-provider", providers: ["plugin-provider"] }],
      }),
      createStores: () => stores,
    }),
    ...overrides,
  };
  return await resolveModelAsync(provider, "missing", agentDir, config, {
    ...stores,
    preparedModelRuntime,
    skipAgentDiscovery: true,
    skipProviderRuntimeHooks: true,
  });
}

describe("unknown model hint", () => {
  it("points a removed or mistyped provider at the full model list", async () => {
    const result = await resolveMissingModel("removed-provider");

    expect(result.model).toBeUndefined();
    expect(result.error).toBe(
      'Unknown model: removed-provider/missing. OpenClaw has no model provider named "removed-provider". Run `openclaw models list --all` to list models and their provider IDs, then retry with one of them.',
    );
  });

  it("keeps the provider's own model list for a provider from a plugin", async () => {
    const result = await resolveMissingModel("plugin-provider");

    expectUnknownModelErrorResult(result, "plugin-provider", "missing");
  });

  it("keeps the provider's own model list for a provider found only by discovery", async () => {
    const result = await resolveMissingModel("discovered-provider", {
      readFullModelCatalog: () => ({
        entries: [{ provider: "discovered-provider", id: "other", name: "Other" }],
        routeVariants: [],
      }),
    });

    expectUnknownModelErrorResult(result, "discovered-provider", "missing");
  });

  it("keeps the provider's own model list for a provider served by an agent harness", async () => {
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.agentHarnesses.push({
      pluginId: "harness-plugin",
      source: "test",
      harness: {
        id: "harness",
        label: "Harness",
        modelCatalogProviderIds: ["harness-provider"],
        supports: () => ({ supported: false }),
        runAttempt: async () => {
          throw new Error("not used");
        },
      },
    });
    const result = await resolveMissingModel("harness-provider", { pluginRegistry });

    expectUnknownModelErrorResult(result, "harness-provider", "missing");
  });
});
