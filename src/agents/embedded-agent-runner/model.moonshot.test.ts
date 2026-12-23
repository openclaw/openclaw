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
const cn = "https://api.moonshot.cn/v1";
const globalEndpoint = "https://api.moonshot.ai/v1";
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
  ["kimi-k3", cn, "openai-completions", true],
  ["kimi-k3.1-pro", cn, "openai-completions", true],
  ["kimi-k3", `${cn}/`, "openai-completions", true],
  ["kimi-k3", globalEndpoint, "openai-completions", true],
  ["kimi-k3", "https://proxy.example.test/v1", "openai-completions", true],
  ["kimi-k3", cn, "openai-responses", false],
  ["not-a-kimi-model", cn, "openai-completions", false],
  ["kimi-k3", cn, "openai-completions", true, true],
  ["kimi-k3.1-pro", cn, "openai-completions", true, true],
  ["kimi-k3", globalEndpoint, "openai-completions", true, true],
] as const)(
  "Moonshot regional resolution: %s at %s with %s",
  async (modelId, baseUrl, api, resolves, cold?: true) => {
    const cfg: OpenClawConfig = {
      ...config,
      models: { mode: "merge", providers: { moonshot: { api, baseUrl, models: [] } } },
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
            staticProviderConfigs: cold ? {} : { moonshot: staticProvider },
          },
        );
        const result = await resolveModelAsync("moonshot", modelId, "/unused-moonshot-agent", cfg, {
          authStorage,
          modelRegistry,
          skipAgentDiscovery: true,
          allowBundledStaticCatalogFallback: true,
          authProfileMode: "api_key",
        });
        if (resolves) {
          expect(result.error).toBeUndefined();
          expect(result.model).toMatchObject({
            id: modelId,
            api,
            baseUrl: baseUrl === `${cn}/` ? cn : baseUrl,
          });
          if (baseUrl.startsWith(cn) || baseUrl === globalEndpoint) {
            expect(result.model).toMatchObject({
              input: ["text", "image", "video"],
              contextWindow: 1_048_576,
              compat: {
                requiresReasoningContentOnAssistantMessages: true,
                defaultThinkingLevel: "max",
                thinkingRequired: true,
              },
            });
          }
          expect(modelRegistry.find("moonshot", modelId)?.baseUrl).toBe(
            cold ? undefined : globalEndpoint,
          );
        } else {
          expect(result.model).toBeUndefined();
          expect(result.error).toContain("Unknown model:");
        }
        expect(cfg.models?.providers?.moonshot?.models).toEqual([]);
      },
    );
  },
);
