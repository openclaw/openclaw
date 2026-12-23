import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stampConfigWriteMetadata } from "../config/io.meta.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginWebFetchProviderEntry } from "../plugins/web-provider-types.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { VERSION } from "../version.js";
import {
  inspectLegacyWebFetchSourceEdit,
  preserveLegacyWebFetchProvider,
} from "./legacy-web-fetch-provider.js";

const resolveProviders = vi.hoisted(() => vi.fn<() => Promise<PluginWebFetchProviderEntry[]>>());
vi.mock("../version.js", async (original) => ({
  ...(await original<typeof import("../version.js")>()),
  VERSION: "2026.12.26",
}));
vi.mock("../plugins/web-fetch-providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/web-fetch-providers.runtime.js")>()),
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
      .mockResolvedValue([entry("late", 55), entry("firecrawl", 50), entry("early", 45)]);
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
          Object.assign(entry(id, 40), {
            credentialPath: "plugins.entries." + id + ".config.apiKey",
            getConfiguredCredentialValue: (cfg: OpenClawConfig | undefined) =>
              cfg?.plugins?.entries?.[id]?.config?.apiKey,
          }),
        ),
        {
          ...entry("unconfigured", 30),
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
      await writeFile(file, "{}");
      const confirmedKeyless = vi.fn();
      expect(
        (await preserveLegacyWebFetchProvider(config, {}, undefined, confirmedKeyless)).config,
      ).toBe(config);
      expect(confirmedKeyless).not.toHaveBeenCalled();
    });
  });

  it.each([40, 80])(
    "never runs an executable credential, and only stops if it could win (order %i)",
    async (order) => {
      const config = {
        ...legacy,
        plugins: {
          entries: {
            external: { config: { apiKey: { source: "exec", provider: "external", id: "ref" } } },
          },
        },
      };
      resolveProviders.mockResolvedValue([
        entry("working", 60),
        {
          ...entry("external", order),
          credentialPath: "plugins.entries.external.config.apiKey",
          getConfiguredCredentialValue: (cfg) => cfg?.plugins?.entries?.external?.config?.apiKey,
        },
      ]);
      const result = await preserveLegacyWebFetchProvider(config, { WORKING: "fixture" });
      if (order < 60) {
        expect(await inspectLegacyWebFetchSourceEdit(config, { WORKING: "fixture" })).toMatch(
          /executable credential.*authoritative config.*external/i,
        );
        expect(result.config).toBe(config);
        expect(result.warnings).toEqual([
          expect.stringMatching(
            /external uses an executable credential.*did not run it.*provider external/,
          ),
        ]);
      } else {
        expect(result.config.tools?.web?.fetch?.provider).toBe("working");
        expect(result.warnings).toBeUndefined();
      }
    },
  );

  it.each([
    [60, 50, "firecrawl"],
    [40, 50, "tinyfish"],
    [50, 50, "firecrawl"],
  ] as const)(
    "pins the old keyed winner by order then provider ID (%s, %s)",
    async (tinyOrder, fireOrder, winner) => {
      resolveProviders.mockResolvedValue([
        entry("tinyfish", tinyOrder),
        entry("firecrawl", fireOrder),
      ]);
      const pinned = await preserveLegacyWebFetchProvider(legacy, {
        FIRECRAWL: "fixture",
        TINYFISH: "fixture",
      });
      expect(pinned.config.tools?.web?.fetch?.provider).toBe(winner);
      expect(pinned.changes).toHaveLength(1);
      expect(pinned.changes[0]).toContain("openclaw config unset tools.web.fetch.provider");
      expect(await preserveLegacyWebFetchProvider(pinned.config, {})).toEqual({
        config: pinned.config,
        changes: [],
      });
    },
  );

  it.each([
    [{}, undefined],
    [{ FIRECRAWL: "fixture" }, "firecrawl"],
  ] as const)(
    "ignores an unranked provider reusing a search key alone or alongside a ranked provider (%j)",
    async (keys, expected) => {
      const config = {
        ...legacy,
        plugins: {
          entries: { reader: { config: { webSearch: { apiKey: "search-only-fixture" } } } },
        },
      };
      const getFallback = vi.fn(() => ({
        path: "plugins.entries.reader.config.webSearch.apiKey",
        value: config.plugins.entries.reader.config.webSearch.apiKey,
      }));
      resolveProviders.mockResolvedValue([
        { ...entry("reader"), getConfiguredCredentialFallback: getFallback },
        entry("firecrawl", 50),
      ]);
      const confirmedKeyless = vi.fn();
      const result = await preserveLegacyWebFetchProvider(
        config,
        keys,
        undefined,
        confirmedKeyless,
      );
      expect(confirmedKeyless).not.toHaveBeenCalled();
      expect(result.config.tools?.web?.fetch?.provider).toBe(expected);
      expect(result.warnings).toBeUndefined();
      expect(getFallback).not.toHaveBeenCalled();
    },
  );

  it("preserves a provider with a plugin-scoped fallback credential without writing the key", async () => {
    const config = {
      ...legacy,
      plugins: { entries: { third: { config: { apiKey: "config-only" } } } },
    };
    resolveProviders.mockResolvedValue([
      {
        ...entry("third", 40),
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

  it("keeps an unavailable saved preference and identifies the verified legacy alternative", async () => {
    const config = { ...legacy, tools: { web: { fetch: { provider: "removed-plugin" } } } };
    const result = await preserveLegacyWebFetchProvider(config, env);
    expect(result.config).toBe(config);
    expect(result.changes).toEqual([]);
    expect(result.warnings?.[0]).toMatch(
      /removed-plugin.*unavailable.*early.*tools.web.fetch.provider/i,
    );
    expect(await inspectLegacyWebFetchSourceEdit(config, env)).toBe(result.warnings?.[0]);
    const selected = entry("removed-plugin");
    Object.defineProperty(selected, "autoDetectOrder", {
      get() {
        throw new Error("observed rank of existing explicit choice");
      },
    });
    resolveProviders.mockResolvedValue([selected]);
    expect(await preserveLegacyWebFetchProvider(config, env)).toEqual({ config, changes: [] });
  });

  it.each([
    {},
    { meta: { lastTouchedVersion: "2026.12.19" } },
    { meta: { lastTouchedVersion: "2099.1.1" } },
    stampConfigWriteMetadata({}, VERSION, null),
    { ...legacy, tools: { web: { fetch: { enabled: false } } } },
    {
      meta: { ...legacy.meta, migrations: { webFetchProvider: true } },
      tools: { web: { fetch: { provider: "chosen" } } },
    },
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
      (await preserveLegacyWebFetchProvider(edited, { ...env, LATE: "fixture" }, "2026.12.18"))
        .config.tools?.web?.fetch,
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
