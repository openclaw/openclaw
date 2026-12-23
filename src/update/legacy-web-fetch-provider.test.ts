import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stampConfigWriteMetadata } from "../config/io.meta.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginWebFetchProviderEntry } from "../plugins/web-provider-types.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { VERSION } from "../version.js";
import { preserveLegacyWebFetchProvider } from "./legacy-web-fetch-provider.js";

const resolveProviders = vi.hoisted(() => vi.fn<() => Promise<PluginWebFetchProviderEntry[]>>());
vi.mock("../version.js", async (original) => ({
  ...(await original<typeof import("../version.js")>()),
  VERSION: "2026.12.26",
}));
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
const env = { EARLY: "first" };

describe("legacy credential-ordered fetch provider migration", () => {
  beforeEach(() => {
    resolveProviders
      .mockReset()
      .mockResolvedValue([entry("late", 55), entry("firecrawl"), entry("early", 45)]);
  });

  it.each([
    [env, "early"],
    [{ EARLY: "   ", FIRECRAWL: "second" }, "firecrawl"],
    [{ LATE: "last" }, "late"],
    [{}, undefined],
  ] as const)(
    "preserves only an unambiguous credential-bearing provider",
    async (keys, expected) => {
      const result = await preserveLegacyWebFetchProvider(legacy, keys);
      expect(result.config.tools?.web?.fetch?.provider).toBe(expected);
      if (!expected) {
        expect(result.config).toBe(legacy);
      }
    },
  );

  it.each(["", " \t "])(
    "preserves the pre-upgrade fallback for a blank field (%j) without repinning an opt-out",
    async (provider) => {
      const old = { ...legacy, tools: { web: { fetch: { provider, maxChars: 4321 } } } };
      const touched = stampConfigWriteMetadata(old, VERSION, old);
      expect(touched.meta?.migrations?.webFetchProvider).not.toBe(true);
      const pinned = await preserveLegacyWebFetchProvider(old, { FIRECRAWL: "fixture" });
      expect(pinned.config.tools?.web?.fetch).toEqual({ provider: "firecrawl", maxChars: 4321 });
      const cleared = { ...pinned.config, tools: old.tools };
      expect((await preserveLegacyWebFetchProvider(cleared, { FIRECRAWL: "fixture" })).config).toBe(
        cleared,
      );
    },
  );

  it("pins the only usable file credential without overwriting an unresolved sibling", async () => {
    await withTempDir("openclaw-fetch-upgrade-", async (dir) => {
      const file = path.join(dir, "refs.json");
      await writeFile(file, JSON.stringify({ usable: "fixture" }), { mode: 0o600 });
      const ref = (id: string) => ({ source: "file" as const, provider: "fixture", id });
      const config = {
        ...legacy,
        plugins: {
          entries: {
            working: { config: { apiKey: ref("/usable") } },
            broken: { config: { apiKey: ref("/missing") } },
          },
        },
        secrets: { providers: { fixture: { source: "file" as const, path: file } } },
      };
      resolveProviders.mockResolvedValue([
        ...["broken", "working"].map((id) =>
          Object.assign(entry(id), {
            credentialPath: "plugins.entries." + id + ".config.apiKey",
            getConfiguredCredentialValue: (cfg: OpenClawConfig | undefined) =>
              cfg?.plugins?.entries?.[id]?.config?.apiKey,
          }),
        ),
        {
          ...entry("unconfigured"),
          credentialPath: "plugins.entries.unconfigured.config.apiKey",
          getConfiguredCredentialValue: () => ref("/usable"),
        },
      ]);
      const pinned = await preserveLegacyWebFetchProvider(config, {
        BROKEN: "not-the-configured-ref",
      });
      expect(pinned.config.tools?.web?.fetch?.provider).toBe("working");
      expect(pinned.config.plugins).toBe(config.plugins);
      expect((await preserveLegacyWebFetchProvider(pinned.config, {})).config).toBe(pinned.config);
    });
  });

  it("leaves executable references unchecked instead of pinning a competing provider", async () => {
    const config = {
      ...legacy,
      plugins: {
        entries: {
          external: { config: { apiKey: { source: "exec", provider: "external", id: "ref" } } },
        },
      },
    };
    resolveProviders.mockResolvedValue([
      entry("working"),
      {
        ...entry("external"),
        credentialPath: "plugins.entries.external.config.apiKey",
        getConfiguredCredentialValue: (cfg) => cfg?.plugins?.entries?.external?.config?.apiKey,
      },
    ]);
    const result = await preserveLegacyWebFetchProvider(config, { WORKING: "fixture" });
    expect(result.config).toBe(config);
    expect(result.warnings).toEqual([
      expect.stringMatching(
        /did not run executable credentials for external.*provider working.*provider external/,
      ),
    ]);
  });

  it("does not replay plugin priorities or invent a previous winner when several providers were eligible", async () => {
    const first = entry("firecrawl", 50),
      second = entry("tinyfish", 60);
    for (const provider of [first, second]) {
      Object.defineProperty(provider, "autoDetectOrder", {
        get() {
          throw new Error("ignored fetch priority was read");
        },
      });
    }
    resolveProviders.mockResolvedValue([second, first]);
    const result = await preserveLegacyWebFetchProvider(legacy, {
      FIRECRAWL: "first",
      TINYFISH: "second",
    });
    expect(result.config).toBe(legacy);
    expect(result.changes).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining("tinyfish, firecrawl")]);
  });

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
      expect((await preserveLegacyWebFetchProvider(config, env, null)).config).toBe(config);
      expect(resolveProviders).not.toHaveBeenCalled();
    },
  );

  it("keeps an existing unstamped profile eligible after another setting advances its config version", async () => {
    const before = { agents: { defaults: { model: "example/fixture" } } };
    const edited = stampConfigWriteMetadata(
      { ...before, tools: { web: { fetch: { maxChars: 7654 } } } },
      VERSION,
      before,
    );
    expect(edited.meta?.lastTouchedVersion).toBe(VERSION);
    expect(edited.meta?.migrations?.webFetchProvider).toBeUndefined();
    expect(
      (await preserveLegacyWebFetchProvider(edited, env, "2026.12.18")).config.tools?.web?.fetch,
    ).toEqual({ maxChars: 7654, provider: "early" });
    expect((await preserveLegacyWebFetchProvider(edited, env, VERSION)).config).toBe(edited);
  });

  it("does not mistake an unstamped new install's current state writer for an upgrade", async () => {
    expect((await preserveLegacyWebFetchProvider({}, env, VERSION)).changes).toEqual([]);
    expect(resolveProviders).not.toHaveBeenCalled();
    expect(
      (await preserveLegacyWebFetchProvider({}, env, "2026.12.18")).config.tools?.web?.fetch
        ?.provider,
    ).toBe("early");
  });
});
