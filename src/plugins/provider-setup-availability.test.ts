import { beforeEach, expect, it, vi } from "vitest";
import {
  getCurrentPluginMetadataSnapshot,
  setGatewayPluginMetadataSnapshot,
} from "./current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-state.js";
import { getPluginCache } from "./plugin-cache.js";
import { createEmptyPluginMetadataSnapshot } from "./plugin-metadata-empty.test-support.js";
import {
  detectAvailableSetupProviderIds,
  probeSetupProviderChoices,
} from "./provider-setup-availability.js";

const loadManifestMetadataSnapshot = vi.hoisted(() => vi.fn());
const resolveManifestProviderAuthChoices = vi.hoisted(() => vi.fn());
const enablePluginInConfig = vi.hoisted(() => vi.fn());
const enablePluginWithCapabilityConsent = vi.hoisted(() => vi.fn());
const resolvePluginProvidersCore = vi.hoisted(() => vi.fn(() => []));

// mock-isolation: The fixture supplies the inventory instead of discovering installed plugins.
vi.mock("./manifest-contract-eligibility.js", () => ({ loadManifestMetadataSnapshot }));
// mock-isolation: Auth choices come from the synthetic setup inventory, not installed providers.
vi.mock("./provider-auth-choices.js", () => ({ resolveManifestProviderAuthChoices }));
// mock-isolation: Simulate capability consent without persisting plugin configuration changes.
vi.mock("./enable.js", () => ({ enablePluginInConfig, enablePluginWithCapabilityConsent }));
// mock-isolation: Availability probes use controlled providers without loading runtime integrations.
vi.mock("./providers.runtime.js", () => ({ resolvePluginProvidersCore }));

beforeEach(() => {
  vi.clearAllMocks();
  loadManifestMetadataSnapshot.mockReturnValue(createEmptyPluginMetadataSnapshot());
  resolveManifestProviderAuthChoices.mockReturnValue([
    {
      pluginId: "ollama",
      providerId: "ollama",
      methodId: "local",
      choiceId: "ollama",
      appGuidedDiscovery: true,
      assistantVisibility: "detected-only",
    },
  ]);
  enablePluginInConfig.mockImplementation((config: unknown) => ({ config, enabled: true }));
  enablePluginWithCapabilityConsent.mockImplementation(enablePluginInConfig);
});

it("does not execute a discovery runtime that needs capability consent", async () => {
  const config = { plugins: { entries: { ollama: { enabled: false } } } };
  enablePluginWithCapabilityConsent.mockResolvedValueOnce({ config, enabled: false });
  await expect(detectAvailableSetupProviderIds({ config })).resolves.toEqual(new Set());
  expect(resolvePluginProvidersCore).not.toHaveBeenCalled();
  expect(config.plugins.entries.ollama.enabled).toBe(false);
});

it("keeps each discovery callback in its own inventory and operation cache", async () => {
  const outerCache = getPluginCache();
  const outerSnapshot = getCurrentPluginMetadataSnapshot();
  async function checkScope(workspaceDir: string, nested?: () => Promise<void>) {
    const metadataSnapshot = createEmptyPluginMetadataSnapshot(workspaceDir);
    const parent = getPluginCache();
    const results = await probeSetupProviderChoices(
      { config: {}, choices: resolveManifestProviderAuthChoices(), metadataSnapshot, workspaceDir },
      async () => {
        const cache = getPluginCache();
        expect(cache).not.toBe(parent);
        await nested?.();
        expect(getPluginCache()).toBe(cache);
        expect(getCurrentPluginMetadataSnapshot({ workspaceDir })).toBe(metadataSnapshot);
        expect(getCurrentPluginMetadataSnapshot({ workspaceDir: "other" })).toBeUndefined();
        return workspaceDir;
      },
    );
    expect(results).toEqual([workspaceDir]);
  }
  await checkScope("first", () => checkScope("second"));
  expect(getPluginCache()).toBe(outerCache);
  expect(getCurrentPluginMetadataSnapshot()).toBe(outerSnapshot);
});

it("checks the requested workspace and policy when the Gateway supplied the inventory", async () => {
  const workspaceDir = "setup";
  const metadataSnapshot = createEmptyPluginMetadataSnapshot(workspaceDir);
  const enabledConfig = { plugins: { entries: { ollama: { enabled: true } } } };
  enablePluginInConfig.mockReturnValue({ enabled: true, config: enabledConfig });
  setGatewayPluginMetadataSnapshot(metadataSnapshot);
  try {
    const [result] = await probeSetupProviderChoices(
      { config: {}, choices: resolveManifestProviderAuthChoices(), metadataSnapshot, workspaceDir },
      async (_choice, _provider, context) => ({
        matching: getCurrentPluginMetadataSnapshot({ config: context.config, workspaceDir }),
        other: getCurrentPluginMetadataSnapshot({ workspaceDir: "elsewhere" }),
        denied: getCurrentPluginMetadataSnapshot({
          workspaceDir,
          config: { plugins: { deny: ["ollama"] } },
        }),
        redirected: getCurrentPluginMetadataSnapshot({
          workspaceDir,
          env: { ...process.env, OPENCLAW_BUNDLED_PLUGINS_DIR: "/fixture/alternate" },
        }),
      }),
    );
    expect(result?.matching).toBe(metadataSnapshot);
    expect(result?.other).toBeUndefined();
    expect(result?.denied).toBeUndefined();
    expect(result?.redirected).toBeUndefined();
    expect(getCurrentPluginMetadataSnapshot()).toBe(metadataSnapshot);
  } finally {
    clearCurrentPluginMetadataSnapshot();
  }
});

it("omits a setup choice whose runtime provider is missing", async () => {
  await expect(detectAvailableSetupProviderIds({ config: {} })).resolves.toEqual(new Set());
  expect(resolvePluginProvidersCore).toHaveBeenCalledOnce();
});
