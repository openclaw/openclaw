import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import { logWarn } from "../logger.js";
import type { PluginWebFetchProviderEntry } from "../plugins/types.js";
import { createWebFetchTestProvider } from "../test-utils/web-provider-runtime.test-helpers.js";

const { fetchProviders } = vi.hoisted(() => ({
  fetchProviders: vi.fn<() => PluginWebFetchProviderEntry[]>(),
}));
vi.mock("../plugins/web-fetch-providers.runtime.js", async (original) => ({
  ...(await original<typeof import("../plugins/web-fetch-providers.runtime.js")>()),
  resolvePluginWebFetchProviders: fetchProviders,
}));
vi.mock("../logger.js", async (original) => ({
  ...(await original<typeof import("../logger.js")>()),
  logWarn: vi.fn(),
}));

function provider(id: string, autoDetectOrder?: number, ready = true) {
  const entry = createWebFetchTestProvider({
    pluginId: id,
    id,
    credentialPath: `plugins.entries.${id}.config.webFetch.apiKey`,
    autoDetectOrder,
    getConfiguredCredentialValue: () => (ready ? "test-key" : undefined),
  });
  return { ...entry, envVars: [], createTool: vi.fn(entry.createTool) };
}
const oldConfig = { meta: { lastTouchedVersion: "2026.12.18" } };
const runtimeWebFetch = {
  providerSource: "auto-detect" as const,
  selectedProvider: "late",
  diagnostics: [],
};

describe("web fetch runtime", () => {
  let resolveWebFetchDefinition: typeof import("./runtime.js").resolveWebFetchDefinition;
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    ({ resolveWebFetchDefinition } = await import("./runtime.js"));
  });
  it("never selects a fallback from multiple ready providers or their obsolete priority fields", () => {
    const entries = [provider("late", 55), provider("firecrawl"), provider("early", -100)];
    const config = { ...oldConfig, tools: { web: { search: { provider: "late" } } } };
    for (const entry of entries) {
      Object.defineProperty(entry, "autoDetectOrder", {
        get() {
          throw new Error("ignored fetch priority was read");
        },
      });
    }
    fetchProviders.mockReturnValue(entries);
    expect(resolveWebFetchDefinition({ config, runtimeWebFetch })).toBeNull();
    expect(resolveWebFetchDefinition({ config, runtimeWebFetch })).toBeNull();
    expect(logWarn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("No provider was selected"),
    );
    for (const entry of entries) {
      expect(entry.createTool).not.toHaveBeenCalled();
    }
  });
  it("retries a missing credential without interpreting keyless support as a legacy choice", () => {
    const keyless = { ...provider("keyless", 1, false), requiresCredential: false };
    fetchProviders.mockReturnValueOnce([keyless]).mockReturnValueOnce([keyless, provider("late")]);
    expect(resolveWebFetchDefinition({ config: oldConfig })).toBeNull();
    expect(logWarn).not.toHaveBeenCalled();
    expect(resolveWebFetchDefinition({ config: oldConfig })).toBeNull();
    expect(logWarn).toHaveBeenCalledWith(
      expect.stringContaining("config set tools.web.fetch.provider late"),
    );
  });
  it.each([
    { meta: { lastTouchedVersion: "2099.1.1" } },
    { meta: { ...oldConfig.meta, migrations: { webFetchProvider: true } } },
    { ...oldConfig, tools: { web: { fetch: { enabled: false } } } },
    { ...oldConfig, plugins: { enabled: false } },
  ] satisfies OpenClawConfig[])("skips discovery when no upgrade notice applies", (config) => {
    expect(resolveWebFetchDefinition({ config })).toBeNull();
    expect(fetchProviders).not.toHaveBeenCalled();
    expect(logWarn).not.toHaveBeenCalled();
  });
  it("uses only a ready explicit selection, regardless of search or stale runtime metadata", () => {
    const ready = provider("ready");
    const keyless = { ...provider("keyless", 1, false), requiresCredential: false };
    const unready = provider("unready", 1, false);
    fetchProviders.mockReturnValue([unready, ready, keyless]);
    for (const [selected, expected] of [
      ["unready", null],
      ["missing", null],
      ["ready", "ready"],
      ["keyless", "keyless"],
    ] as const) {
      const config = {
        tools: { web: { search: { provider: "ready" }, fetch: { provider: selected } } },
      };
      expect(resolveWebFetchDefinition({ config, runtimeWebFetch })?.provider.id ?? null).toBe(
        expected,
      );
    }
    expect(unready.createTool).not.toHaveBeenCalled();
    expect(ready.createTool).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeMetadata: undefined }),
    );
    expect(logWarn).not.toHaveBeenCalled();
  });
  it("does not let a non-slot provider hint select or replace a fetch provider", () => {
    fetchProviders.mockReturnValue([provider("saved"), provider("override")]);
    const stale = { providerId: "override", config: {} };
    expect(resolveWebFetchDefinition(stale)).toBeNull();
    const selected = { ...stale, config: { tools: { web: { fetch: { provider: "saved" } } } } };
    expect(resolveWebFetchDefinition(selected)?.provider.id).toBe("saved");
  });
});
