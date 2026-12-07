import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildManifestModelProviderConfig } from "../../plugin-sdk/provider-catalog-shared.js";
import { acquireBundledCapabilityRuntimeRegistry } from "../../plugins/bundled-capability-runtime.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { AuthStorage, ModelRegistry } from "../sessions/index.js";
import { resolveModelAsync } from "./model.js";

const rootDir = fileURLToPath(new URL("../../../extensions/moonshot", import.meta.url));
const loaded = loadPluginManifest(rootDir);
if (!loaded.ok) {
  throw new Error(loaded.error);
}
const metadataSnapshot = createPluginMetadataSnapshotFixture({
  plugins: [{ ...loaded.manifest, rootDir }],
});
const staticProvider = buildManifestModelProviderConfig({
  providerId: "moonshot",
  catalog: expectDefined(loaded.manifest.modelCatalog?.providers?.moonshot, "Moonshot catalog"),
});
const config: OpenClawConfig = {
  plugins: { allow: ["moonshot"], entries: { moonshot: { enabled: true } } },
};
let captured: Awaited<ReturnType<typeof acquireBundledCapabilityRuntimeRegistry>>;
beforeAll(async () => {
  captured = await acquireBundledCapabilityRuntimeRegistry({
    pluginIds: ["moonshot"],
    config,
    preferBuiltPluginArtifacts: false,
    env: {
      ...process.env,
      OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../../../extensions", import.meta.url)),
    },
  });
});
afterAll(() => captured?.release());

it.each([
  { baseUrl: "https://api.moonshot.cn/v1", modelId: "kimi-k3", cold: true },
  { baseUrl: "https://api.moonshot.cn/v1/", modelId: "kimi-k3.1-pro" },
  { baseUrl: "https://api.moonshot.ai/v1", modelId: "kimi-k3", cold: true },
  { baseUrl: "https://proxy.example.test/v1", modelId: "kimi-k3" },
  { baseUrl: "https://api.moonshot.cn/v1", modelId: "kimi-does-not-exist", missing: true },
  {
    baseUrl: "https://api.moonshot.cn/v1",
    modelId: "kimi-k3",
    unsupportedApi: true,
    missing: true,
  },
])("resolves only supported Moonshot models and routes: $modelId at $baseUrl", async (scenario) => {
  const cfg: OpenClawConfig = {
    ...config,
    models: {
      mode: "merge",
      providers: {
        moonshot: {
          api: scenario.unsupportedApi ? "openai-responses" : "openai-completions",
          baseUrl: scenario.baseUrl,
          models: [],
        },
      },
    },
  };
  await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: captured.registry },
    async () => {
      const authStorage = AuthStorage.inMemory({});
      const modelRegistry = ModelRegistry.fromCapturedSources(authStorage, "/unused/models.json", {
        modelsJsonContents: null,
        pluginCatalogs: [],
        pluginMetadataSnapshot: metadataSnapshot,
        staticProviderConfigs: scenario.cold ? {} : { moonshot: staticProvider },
      });
      const resolved = await resolveModelAsync(
        "moonshot",
        scenario.modelId,
        "/unused-moonshot-agent",
        cfg,
        {
          authStorage,
          modelRegistry,
          skipAgentDiscovery: true,
          allowBundledStaticCatalogFallback: true,
          authProfileMode: "api_key",
        },
      );
      if (scenario.missing) {
        expect(resolved.model).toBeUndefined();
        expect(resolved.error).toContain("Unknown model");
        return;
      }
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        id: scenario.modelId,
        api: "openai-completions",
        baseUrl: scenario.baseUrl.replace(/\/$/, ""),
      });
      if (scenario.baseUrl.startsWith("https://api.moonshot.")) {
        expect(resolved.model?.compat).toMatchObject({
          thinkingRequired: true,
          supportsReasoningEffort: true,
        });
        if (scenario.modelId === "kimi-k3") {
          expect(resolved.model?.compat).toHaveProperty("codeMode", "preferred");
        }
        expect(resolved.model?.input).toContain("video");
      }
      expect(cfg.models?.providers?.moonshot?.models).toEqual([]);
      expect(modelRegistry.find("moonshot", scenario.modelId)?.baseUrl).toBe(
        scenario.cold ? undefined : "https://api.moonshot.ai/v1",
      );
    },
  );
});
