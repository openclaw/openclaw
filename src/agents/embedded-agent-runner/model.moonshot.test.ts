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
const catalog = expectDefined(
  loaded.manifest.modelCatalog?.providers?.moonshot,
  "Moonshot catalog",
);
const staticProvider = buildManifestModelProviderConfig({ providerId: "moonshot", catalog });
const globalEndpoint = "https://api.moonshot.ai/v1";
const cnEndpoint = "https://api.moonshot.cn/v1";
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

// Issue #214330: CN onboarding writes a connection-only provider entry (merge mode leaves
// `models: []`); bundled Kimi models must still resolve on the native China endpoint.
it.each([
  { name: "global endpoint", baseUrl: globalEndpoint },
  { name: "CN endpoint", baseUrl: cnEndpoint },
])(
  "resolves bundled Kimi models with an empty merge-mode row list on the $name",
  async ({ baseUrl }) => {
    const cfg: OpenClawConfig = {
      ...config,
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            api: "openai-completions",
            baseUrl,
            models: [],
          },
        },
      },
    };
    await withPluginRuntimeGenerationScope(
      { metadataSnapshot, pluginRegistry: captured.registry },
      async () => {
        const authStorage = AuthStorage.inMemory({});
        const modelRegistry = ModelRegistry.fromCapturedSources(
          authStorage,
          "/unused/models.json",
          {
            modelsJsonContents: null,
            pluginCatalogs: [],
            pluginMetadataSnapshot: metadataSnapshot,
            staticProviderConfigs: { moonshot: staticProvider },
          },
        );
        for (const modelId of ["kimi-k3", "kimi-k3.1-pro"]) {
          expect(modelRegistry.find("moonshot", modelId)?.baseUrl).toBe(globalEndpoint);
          const resolved = await resolveModelAsync("moonshot", modelId, "/unused-agent", cfg, {
            authStorage,
            modelRegistry,
            skipAgentDiscovery: true,
            authProfileMode: "api_key",
          });
          expect(resolved.error).toBeUndefined();
          expect(resolved.model).toMatchObject({
            id: modelId,
            baseUrl,
            api: "openai-completions",
          });
          // The repair must not write generated catalog rows into the saved merge-mode config.
          expect(cfg.models?.providers?.moonshot?.models).toEqual([]);
        }
      },
    );
  },
);
