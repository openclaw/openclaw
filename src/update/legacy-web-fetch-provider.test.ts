import { beforeEach, describe, expect, it, vi } from "vitest";
import { stampConfigWriteMetadata } from "../config/io.meta.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginWebFetchProviderEntry } from "../plugins/web-provider-types.js";
import { VERSION } from "../version.js";
import { preserveLegacyWebFetchProvider } from "./legacy-web-fetch-provider.js";

const resolveProviders = vi.hoisted(() => vi.fn<() => Promise<PluginWebFetchProviderEntry[]>>());
vi.mock("../plugins/web-fetch-providers.runtime.js", () => ({
  resolvePluginWebFetchProvidersAsync: resolveProviders,
}));

function entry(id: string, order?: number): PluginWebFetchProviderEntry {
  return {
    id,
    pluginId: id,
    label: id,
    hint: "",
    placeholder: "",
    signupUrl: "",
    credentialPath: "",
    autoDetectOrder: order,
    envVars: [id.toUpperCase()],
    requiresCredential: false,
    getCredentialValue: () => undefined,
    setCredentialValue: () => {},
    createTool: () => null,
  };
}

const legacy = { meta: { lastTouchedVersion: "2026.12.16" } };
const env = { EARLY: "first", FIRECRAWL: "second", LATE: "third" };

describe("legacy credential-ordered fetch provider migration", () => {
  beforeEach(() => {
    resolveProviders
      .mockReset()
      .mockResolvedValue([entry("late", 55), entry("firecrawl"), entry("early", 45)]);
  });

  it.each([
    [env, "early"],
    [{ ...env, EARLY: "   " }, "firecrawl"],
    [{ LATE: "last" }, "late"],
    [{}, undefined],
  ] as const)(
    "uses the first credential-bearing provider in historical order",
    async (keys, expected) => {
      const result = await preserveLegacyWebFetchProvider(legacy, keys);
      expect(result.config.tools?.web?.fetch?.provider).toBe(expected);
      if (!expected) {
        expect(result.config).toBe(legacy);
      }
    },
  );

  it("preserves a provider with a plugin-scoped fallback credential without writing the key", async () => {
    const config = {
      ...legacy,
      plugins: { entries: { third: { config: { apiKey: "config-only" } } } },
    };
    resolveProviders.mockResolvedValue([
      {
        ...entry("third"),
        getConfiguredCredentialFallback: (cfg) => ({
          path: "plugins.entries.third.config.apiKey",
          value: cfg?.plugins?.entries?.third?.config?.apiKey,
        }),
      },
    ]);
    const result = await preserveLegacyWebFetchProvider(config, {});
    expect(result.config.tools?.web?.fetch).toEqual({ provider: "third" });
    expect(result.config.plugins).toBe(config.plugins);
    expect(result.changes.join(" ")).not.toContain("config-only");
  });

  it.each([
    {},
    { meta: { lastTouchedVersion: "2099.1.1" } },
    stampConfigWriteMetadata({}, VERSION, null),
    { ...legacy, tools: { web: { fetch: { enabled: false } } } },
    { ...legacy, tools: { web: { fetch: { provider: "chosen" } } } },
    { ...legacy, plugins: { enabled: false } },
  ] satisfies OpenClawConfig[])(
    "does not discover or select a provider for an ineligible config",
    async (config) => {
      expect((await preserveLegacyWebFetchProvider(config, env)).config).toBe(config);
      expect(resolveProviders).not.toHaveBeenCalled();
    },
  );

  it("does not mistake an unstamped new install's current state writer for an upgrade", async () => {
    expect((await preserveLegacyWebFetchProvider({}, env, VERSION)).changes).toEqual([]);
    expect(resolveProviders).not.toHaveBeenCalled();
    expect(
      (await preserveLegacyWebFetchProvider({}, env, "2026.12.1")).config.tools?.web?.fetch
        ?.provider,
    ).toBe("early");
  });
});
