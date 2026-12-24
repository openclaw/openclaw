import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { resolveModelProviderCapabilities } from "./model-provider-capabilities.js";

function bundledCapabilities(pluginIds: string[], config: OpenClawConfig) {
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: pluginIds.map((pluginId) => {
      const rootDir = path.resolve("extensions", pluginId);
      const loaded = loadPluginManifest(rootDir, false);
      if (!loaded.ok) {
        throw new Error(loaded.error);
      }
      const { manifest } = loaded;
      return {
        id: manifest.id,
        rootDir,
        origin: "bundled" as const,
        providers: manifest.providers,
        providerAuthChoices: manifest.providerAuthChoices,
      };
    }),
  });
  return resolveModelProviderCapabilities({
    config,
    metadataSnapshot,
    workspaceDir: path.resolve("workspace-fixture"),
  }).capabilities;
}

it("offers Meta API keys and Muse device sign-in before the Muse runtime is installed or enabled", () => {
  const capabilities = bundledCapabilities(["meta"], {
    plugins: { entries: { meta: { enabled: true }, muse: { enabled: false } } },
  });

  expect(capabilities.find((entry) => entry.provider === "meta")).toMatchObject({
    provider: "meta",
    apiKeySupported: true,
    quickApiKeySetup: true,
    loginOptions: [
      expect.objectContaining({
        id: "meta/muse-code",
        brandId: "meta",
        label: "Muse Code",
        kind: "device-code",
        requiresSetup: true,
      }),
    ],
  });
});

it("tells the catalog which providers share a manifest group", () => {
  const capabilities = bundledCapabilities(["google", "minimax"], {
    plugins: { entries: { google: { enabled: true }, minimax: { enabled: true } } },
  });
  const groupOf = (provider: string) =>
    capabilities.find((entry) => entry.provider === provider)?.groupId;

  expect(groupOf("google")).toBe("google");
  expect(groupOf("minimax")).toBe("minimax");
  expect(groupOf("minimax-portal")).toBe("minimax");
});

it("offers each Qwen plan and region instead of an unqualified key", () => {
  const capabilities = bundledCapabilities(["qwen"], {});
  expect(capabilities.map((entry) => entry.quickApiKeySetup)).toEqual([false, false]);
  expect(capabilities.flatMap((entry) => entry.loginOptions?.map((option) => option.id))).toEqual([
    "qwen/qwen-api-key",
    "qwen/qwen-api-key-cn",
    "qwen/qwen-standard-api-key-cn",
    "qwen/qwen-standard-api-key",
    "qwen/qwen-token-plan-cn",
    "qwen/qwen-token-plan",
  ]);
});

it("keeps the free start out of the sign-in list that existing clients show", () => {
  const capability = bundledCapabilities(["openrouter"], {}).find(
    (entry) => entry.provider === "openrouter",
  );
  expect(capability?.freeStart).toMatchObject({ kind: "oauth", free: true });
  expect(capability?.loginOptions?.length).toBeGreaterThan(0);
  expect(capability?.loginOptions?.map((option) => option.id)).not.toContain(
    capability?.freeStart?.id,
  );
});

it("offers llmman a quick API-key setup", () => {
  expect(bundledCapabilities(["llmman"], {})).toMatchObject([
    { provider: "llmman", apiKeySupported: true, quickApiKeySetup: true },
  ]);
});
