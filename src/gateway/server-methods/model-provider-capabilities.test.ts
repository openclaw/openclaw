import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import {
  resolveProviderChannelLoginChoice,
  resolveModelProviderCapabilities,
} from "../../plugins/provider-login-options.js";

function bundledLookup(
  pluginIds: string[],
  config: OpenClawConfig,
  providerAuthAliases?: Record<string, string>,
) {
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
        providerAuthAliases: providerAuthAliases ?? manifest.providerAuthAliases,
        providerAuthChoices: manifest.providerAuthChoices,
      };
    }),
  });
  return { config, metadataSnapshot, workspaceDir: path.resolve("workspace-fixture") };
}

function bundledCapabilities(pluginIds: string[], config: OpenClawConfig) {
  return resolveModelProviderCapabilities(bundledLookup(pluginIds, config)).capabilities;
}

it.each<[string, OpenClawConfig["plugins"], boolean]>([
  ["enabled by default", undefined, true],
  ["explicitly disabled", { entries: { fireworks: { enabled: false } } }, false],
  ["denied", { deny: ["fireworks"] }, false],
  ["excluded by the allowlist", { allow: ["openai"] }, false],
])(
  "offers quick Fireworks key setup according to plugin policy when %s",
  (_, plugins, quickApiKeySetup) => {
    expect(bundledCapabilities(["fireworks"], { plugins })).toMatchObject([
      { provider: "fireworks", apiKeySupported: true, quickApiKeySetup },
    ]);
  },
);

it("offers quick key setup for an explicitly enabled workspace provider", () => {
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "workspace-provider",
        origin: "workspace",
        providers: ["workspace-provider"],
        providerAuthChoices: [
          {
            provider: "workspace-provider",
            method: "api-key",
            choiceId: "workspace-api-key",
            appGuidedSecret: true,
          },
        ],
      },
    ],
  });
  const config = { plugins: { entries: { "workspace-provider": { enabled: true } } } };
  expect(resolveModelProviderCapabilities({ config, metadataSnapshot }).capabilities).toMatchObject(
    [{ provider: "workspace-provider", apiKeySupported: true, quickApiKeySetup: true }],
  );
});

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

it.each([
  [undefined, false, true],
  ["qwen", false, false],
  ["qwen", true, false],
  ["qwen-token-plan", true, true],
] as const)("routes Qwen setup with endpoint %s and alias %s", (endpoint, aliased, inCatalog) => {
  const id = aliased ? "qwen/qwen-token-plan-cn" : "qwen/qwen-standard-api-key-cn";
  const lookup = bundledLookup(
    ["qwen"],
    endpoint
      ? {
          models: {
            providers: { [endpoint]: { baseUrl: "https://example.test/qwen", models: [] } },
          },
        }
      : {},
    aliased ? { "qwen-token-plan": "qwen" } : undefined,
  );
  const options = resolveModelProviderCapabilities(lookup).capabilities.flatMap(
    (entry) => entry.loginOptions ?? [],
  );
  expect(options.some((option) => option.id === id)).toBe(inCatalog);
  const login = resolveProviderChannelLoginChoice(id, lookup, "handoff");
  expect(login).toMatchObject({ status: "resolved", choice: { mode: "setup" } });
  expect(login.status === "resolved" && Boolean(login.choice.appSetupWizardOnly)).toBe(!inCatalog);
});

it("offers llmman a quick API-key setup", () => {
  const lookup = bundledLookup(["llmman"], {});
  const login = resolveProviderChannelLoginChoice("llmman/llmman-api-key", lookup, "handoff");
  expect(login).toMatchObject({ status: "resolved", choice: { mode: "setup" } });
  expect(login).not.toMatchObject({ choice: { appSetupWizardOnly: true } });
  expect(resolveModelProviderCapabilities(lookup).capabilities).toMatchObject([
    { provider: "llmman", apiKeySupported: true, quickApiKeySetup: true },
  ]);
});
