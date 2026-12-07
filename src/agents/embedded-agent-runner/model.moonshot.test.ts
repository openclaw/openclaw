import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import moonshotPlugin from "../../../extensions/moonshot/index.js";
import {
  MOONSHOT_BASE_URL,
  MOONSHOT_CN_BASE_URL,
  MOONSHOT_DEFAULT_MODEL_ID,
  MOONSHOT_DEFAULT_MODEL_REF,
} from "../../../extensions/moonshot/provider-catalog.js";
import { resolveModelRoutes } from "../../../extensions/moonshot/provider-policy-api.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createRuntimeEnv,
  registerSingleProviderPlugin,
} from "../../plugin-sdk/plugin-test-runtime.js";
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
const basePluginConfig: OpenClawConfig = {
  plugins: { allow: ["moonshot"], entries: { moonshot: { enabled: true } } },
};

let captured: Awaited<ReturnType<typeof acquireBundledCapabilityRuntimeRegistry>>;
let registeredProvider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;

beforeAll(async () => {
  captured = await acquireBundledCapabilityRuntimeRegistry({
    pluginIds: ["moonshot"],
    config: basePluginConfig,
    preferBuiltPluginArtifacts: false,
    env: {
      ...process.env,
      OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../../../extensions", import.meta.url)),
    },
  });
  registeredProvider = await registerSingleProviderPlugin(moonshotPlugin);
});

afterAll(() => captured?.release());

async function runMoonshotOnboard(methodId: "api-key" | "api-key-cn", config: OpenClawConfig) {
  const runNonInteractive = expectDefined(
    registeredProvider.auth.find((method) => method.id === methodId)?.runNonInteractive,
    `moonshot ${methodId} non-interactive auth`,
  );
  const toApiKeyCredential = vi.fn(() => null);
  const result = await runNonInteractive({
    authChoice: methodId === "api-key-cn" ? "moonshot-api-key-cn" : "moonshot-api-key",
    config,
    baseConfig: config,
    opts: {},
    runtime: createRuntimeEnv(),
    resolveApiKey: async () => ({ key: "stored-test-key", source: "profile" }),
    toApiKeyCredential,
  });
  expect(toApiKeyCredential).not.toHaveBeenCalled();
  return expectDefined(result, `moonshot ${methodId} onboard config`);
}

async function resolveMoonshotModel(modelId: string, cfg: OpenClawConfig) {
  return await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: captured.registry },
    async () => {
      const authStorage = AuthStorage.inMemory({});
      const modelRegistry = ModelRegistry.fromCapturedSources(authStorage, "/unused/models.json", {
        modelsJsonContents: null,
        pluginCatalogs: [],
        pluginMetadataSnapshot: metadataSnapshot,
        staticProviderConfigs: { moonshot: staticProvider },
      });
      return await resolveModelAsync("moonshot", modelId, "/unused-moonshot-agent", cfg, {
        authStorage,
        modelRegistry,
        skipAgentDiscovery: true,
        authProfileMode: "api_key",
      });
    },
  );
}

describe("Moonshot regional route resolution", () => {
  it("resolves bundled Kimi models after fresh merge-mode CN onboarding without writing catalog rows", async () => {
    const onboarded = await runMoonshotOnboard("api-key-cn", {
      ...basePluginConfig,
      models: { mode: "merge" },
    });
    expect(onboarded.models?.mode).toBe("merge");
    expect(onboarded.models?.providers?.moonshot).toEqual({
      baseUrl: MOONSHOT_CN_BASE_URL,
      api: "openai-completions",
      models: [],
    });

    for (const modelId of [MOONSHOT_DEFAULT_MODEL_ID, "kimi-k3.1-pro"]) {
      const resolved = await resolveMoonshotModel(modelId, onboarded);
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        id: modelId,
        provider: "moonshot",
        api: "openai-completions",
        baseUrl: MOONSHOT_CN_BASE_URL,
      });
      expect(resolved.model?.input).toEqual(expect.arrayContaining(["text", "image", "video"]));
    }
  });

  it("resolves v2026.12.3-shaped merge-mode CN config for both reported Kimi models", async () => {
    const cfg: OpenClawConfig = {
      ...basePluginConfig,
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            baseUrl: MOONSHOT_CN_BASE_URL,
            api: "openai-completions",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          model: { primary: MOONSHOT_DEFAULT_MODEL_REF },
        },
      },
    };

    for (const modelId of ["kimi-k3", "kimi-k3.1-pro"]) {
      const resolved = await resolveMoonshotModel(modelId, cfg);
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        id: modelId,
        provider: "moonshot",
        api: "openai-completions",
        baseUrl: MOONSHOT_CN_BASE_URL,
      });
    }
  });

  it.each([
    {
      label: "global .ai endpoint",
      baseUrl: MOONSHOT_BASE_URL,
      expectedBaseUrl: MOONSHOT_BASE_URL,
    },
    {
      label: "CN endpoint with trailing slash",
      baseUrl: `${MOONSHOT_CN_BASE_URL}/`,
      expectedBaseUrl: MOONSHOT_CN_BASE_URL,
    },
    {
      label: "custom proxy endpoint",
      baseUrl: "https://proxy.example.test/moonshot/v1",
      expectedBaseUrl: "https://proxy.example.test/moonshot/v1",
    },
  ])(
    "resolves bundled Kimi models on $label with empty models[]",
    async ({ baseUrl, expectedBaseUrl }) => {
      const cfg: OpenClawConfig = {
        ...basePluginConfig,
        models: {
          mode: "merge",
          providers: {
            moonshot: {
              baseUrl,
              api: "openai-completions",
              models: [],
            },
          },
        },
      };
      const resolved = await resolveMoonshotModel("kimi-k3", cfg);
      expect(resolved.error).toBeUndefined();
      expect(resolved.model).toMatchObject({
        id: "kimi-k3",
        provider: "moonshot",
        api: "openai-completions",
        baseUrl: expectedBaseUrl,
      });
    },
  );

  it("still rejects unsupported APIs on the native CN endpoint when models[] is empty", async () => {
    const cfg: OpenClawConfig = {
      ...basePluginConfig,
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            baseUrl: MOONSHOT_CN_BASE_URL,
            api: "openai-responses",
            models: [],
          },
        },
      },
    };
    const resolved = await resolveMoonshotModel("kimi-k3", cfg);
    expect(resolved.model).toBeUndefined();
    expect(resolved.error).toContain("Unknown model: moonshot/kimi-k3");
  });

  it("returns null from resolveModelRoutes for custom proxies, userinfo URLs, and non-chat capabilities", () => {
    expect(
      resolveModelRoutes({
        provider: "moonshot",
        modelId: "kimi-k3",
        configuredProvider: { baseUrl: "https://proxy.example.test/v1", api: "openai-completions" },
      }),
    ).toBeNull();
    expect(
      resolveModelRoutes({
        provider: "moonshot",
        modelId: "kimi-k3",
        configuredProvider: {
          baseUrl: "https://user@api.moonshot.cn/v1",
          api: "openai-completions",
        },
      }),
    ).toBeNull();
    expect(
      resolveModelRoutes({
        provider: "moonshot",
        modelId: "kimi-k3",
        capability: "image-generation",
      }),
    ).toBeNull();
  });
});
