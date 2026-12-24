import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stampConfigWriteMetadata } from "../../../config/io.meta.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { hashJson } from "../../../plugins/installed-plugin-index-hash.js";
import * as fetchHistory from "../../../plugins/installed-web-fetch-history.js";
import type { PluginWebFetchProviderEntry } from "../../../plugins/web-provider-types.js";
import { withTempDir } from "../../../test-utils/temp-dir.js";
import { VERSION } from "../../../version.js";
import {
  webFetchRepairRefusal,
  preserveLegacyWebFetchProvider,
} from "./web-fetch-provider-repair.js";

const resolveProviders = vi.hoisted(() => vi.fn<() => Promise<PluginWebFetchProviderEntry[]>>());
vi.mock("../../../version.js", async (original) => ({
  ...(await original<typeof import("../../../version.js")>()),
  VERSION: "2026.12.26",
}));
vi.mock("../../../plugins/web-fetch-providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../plugins/web-fetch-providers.runtime.js")>()),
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

function retainedReaderFixture() {
  const digest = "a".repeat(64),
    owner = {
      id: "reader",
      packageName: "@fixture/reader",
      packageVersion: "1.0.0",
      rootDir: "/fixture/reader",
      origin: "global" as const,
    };
  const install = {
    source: "npm" as const,
    resolvedName: owner.packageName,
    resolvedVersion: owner.packageVersion,
    installPath: owner.rootDir,
    integrity: "synthetic-integrity",
    sourceSnapshotDigests: {
      reader: { contentDigest: digest, dependencyClosureDigest: "c".repeat(64) },
    },
  };
  const prior = {
    pluginId: owner.id,
    packageName: owner.packageName,
    packageVersion: owner.packageVersion,
    rootDir: owner.rootDir,
    origin: owner.origin,
    enabled: true,
    installRecordHash: hashJson(install),
    contributions: {
      channels: [],
      channelConfigs: [],
      providers: [],
      modelCatalogProviders: [],
      modelSupportPrefixes: [],
      modelSupportPatterns: [],
      autoEnableProviderIds: [],
      commandAliases: [],
      contracts: { webFetchProviders: ["reader"] },
    },
  };
  return {
    owner,
    digest,
    prior,
    install,
    closure: install.sourceSnapshotDigests.reader.dependencyClosureDigest,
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
    "preserves the keyed fallback or records completed evaluation without selecting one",
    async (keys, expected) => {
      const result = await preserveLegacyWebFetchProvider(legacy, keys);
      expect(result.config.tools?.web?.fetch?.provider).toBe(expected);
      if (!expected) {
        expect(result.config).toEqual({
          meta: { ...legacy.meta, migrations: { webFetchProvider: true } },
        });
        expect((await preserveLegacyWebFetchProvider(result.config, env)).config).toBe(
          result.config,
        );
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
      const pending = await preserveLegacyWebFetchProvider(config, {}, "2026.12.18");
      expect(pending.config).toBe(config);
      expect(pending.warnings?.[0]).toMatch(/credential.*restore.*doctor --fix/is);
      await writeFile(file, JSON.stringify({ usable: "restored" }));
      expect(
        (await preserveLegacyWebFetchProvider(config, {}, "2026.12.18")).config.tools?.web?.fetch
          ?.provider,
      ).toBe("working");
      const later = await preserveLegacyWebFetchProvider(config, {}, VERSION);
      expect(later.config).toBe(config);
      expect(later.warnings?.[0]).toMatch(/cannot verify.*config unset tools.web.fetch.provider/is);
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
        expect(await webFetchRepairRefusal(config, { WORKING: "fixture" })).toMatch(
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
      const history = vi
        .spyOn(fetchHistory, "readUnrankedWebFetchHistory")
        .mockResolvedValue(new Map([["reader", "introduced"]]));
      try {
        const result = await preserveLegacyWebFetchProvider(config, keys);
        const restart = await preserveLegacyWebFetchProvider(result.config, {});
        const third = await preserveLegacyWebFetchProvider(restart.config, {
          FIRECRAWL: "first-seen-on-third-process",
        });
        expect(third.config.tools?.web?.fetch?.provider).toBe(expected);
        expect(result.config.meta?.migrations?.webFetchProvider).toBe(true);
        expect(result.warnings).toBeUndefined();
        expect(restart.config).toBe(result.config);
        expect(third.changes).toEqual([]);
      } finally {
        history.mockRestore();
      }
      expect(getFallback).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["verified", false, "reader"],
    ["verified", true, "firecrawl"],
    ["unknown", true, undefined],
  ] as const)(
    "uses release last-place order only for a %s unranked registration (ranked key %s)",
    async (status, rankedKey, expected) => {
      const history = vi
        .spyOn(fetchHistory, "readUnrankedWebFetchHistory")
        .mockResolvedValue(new Map([["reader", status]]));
      try {
        resolveProviders.mockResolvedValue([entry("reader"), entry("firecrawl", 50)]);
        const keys = { READER: "fixture", ...(rankedKey ? { FIRECRAWL: "fixture" } : {}) };
        const first = await preserveLegacyWebFetchProvider(legacy, keys);
        expect(first.config.tools?.web?.fetch?.provider).toBe(expected);
        if (status === "unknown") {
          expect(first.config).toBe(legacy);
          expect(await webFetchRepairRefusal(legacy, keys)).toMatch(
            /reader.*cannot verify|cannot verify.*reader/i,
          );
          expect(
            (await preserveLegacyWebFetchProvider(first.config, { FIRECRAWL: "added-later" }))
              .config,
          ).toBe(legacy);
        }
      } finally {
        history.mockRestore();
      }
    },
  );

  it("never promotes a candidate-appended source admission into historical eligibility on later Doctor runs", async () => {
    const { owner, digest, prior, install, closure } = retainedReaderFixture();
    const { sourceSnapshotDigests: _unrecorded, ...originalInstall } = install;
    const base = { ...prior, installRecordHash: hashJson(originalInstall) };
    const appended = {
      ...base,
      sourceAdmissions: {
        candidate: {
          signature: "current-candidate",
          sourceDigest: digest,
          nativeArtifacts: {},
          nativeNamespaces: {},
        },
      },
    };
    let snapshot: typeof base = base;
    const history = vi
      .spyOn(fetchHistory, "readUnrankedWebFetchHistory")
      .mockImplementation(
        async () =>
          new Map([
            [
              "reader",
              fetchHistory.classifyUnrankedWebFetchHistory(
                "reader",
                owner,
                digest,
                snapshot,
                originalInstall,
                closure,
              ),
            ],
          ]),
      );
    try {
      resolveProviders.mockResolvedValue([entry("reader"), entry("firecrawl", 50)]);
      for (const [previous, keys] of [
        [base, {}],
        [appended, {}],
        [appended, { FIRECRAWL: "third-process-only" }],
      ] as const) {
        snapshot = previous;
        expect(
          fetchHistory.classifyUnrankedWebFetchHistory(
            "reader",
            owner,
            digest,
            snapshot,
            originalInstall,
            closure,
          ),
        ).toBe("unknown");
        const plan = await preserveLegacyWebFetchProvider(legacy, keys);
        expect(plan.config).toBe(legacy);
        expect(plan.changes).toEqual([]);
        expect(plan.warnings?.[0]).toContain("cannot verify");
      }
    } finally {
      history.mockRestore();
    }
  });

  it.each(["environment", "literal", "file"] as const)(
    "does not pin a later %s credential after an unresolved fetch registration disappears between Doctor repairs",
    async (source) => {
      const [
        { withOpenClawTestState },
        { createConfigIO },
        { planAutomaticConfigRepair, commitAutomaticConfigRepair },
      ] = await Promise.all([
        import("../../../test-utils/openclaw-test-state.js"),
        import("../../../config/io.factory.js"),
        import("./automatic-config-repair.js"),
      ]);
      await withOpenClawTestState(
        { label: "late-key-after-registration-removal" },
        async (state) => {
          await writeFile(
            state.configPath,
            JSON.stringify({
              meta: { lastTouchedVersion: "2026.12.18" },
              gateway: { mode: "local" },
            }),
          );
          const run = async (writer: string, lateKey: boolean) => {
            const repairEnv = {
              ...state.env,
              FIRECRAWL: lateKey ? "only-after-second-repair" : "",
            };
            const io = createConfigIO({
              configPath: state.configPath,
              env: repairEnv,
              observe: false,
            });
            const source = await io.readConfigFileSnapshot({ observe: false });
            const plan = await planAutomaticConfigRepair(source, undefined, repairEnv, {
              startupState: { stateAppVersion: writer },
            });
            if (plan) {
              await commitAutomaticConfigRepair(plan, source);
            }
            return (await io.readConfigFileSnapshot({ observe: false })).sourceConfig;
          };
          resolveProviders.mockResolvedValue([entry("firecrawl", 50), entry("reader")]);
          const first = await run("2026.12.18", false);
          expect(first.tools?.web?.fetch?.provider).toBeUndefined();
          expect(first.meta?.migrations?.webFetchProvider).toBeUndefined();
          const second = await run(VERSION, false);
          expect(second.meta?.migrations?.webFetchProvider).toBeUndefined();
          const fire = entry("firecrawl", 50);
          if (source !== "environment") {
            const file = state.path("later-key.json");
            await writeFile(file, JSON.stringify({ key: "new-on-third" }), { mode: 0o600 });
            const ref = { source: "file", provider: "later", id: "/key" };
            const apiKey = source === "file" ? ref : "later-literal";
            await writeFile(
              state.configPath,
              JSON.stringify({
                meta: { lastTouchedVersion: "2026.12.18" },
                gateway: { mode: "local" },
                plugins: { entries: { firecrawl: { config: { webFetch: { apiKey } } } } },
                secrets: { providers: { later: { source: "file", path: file } } },
              }),
            );
            fire.credentialPath = "plugins.entries.firecrawl.config.webFetch.apiKey";
            fire.getConfiguredCredentialValue = () => apiKey;
          }
          resolveProviders.mockResolvedValue([fire]);
          const third = await run(VERSION, source === "environment");
          expect(third.tools?.web?.fetch?.provider).toBeUndefined();
          expect(third.meta?.migrations?.webFetchProvider).toBeUndefined();
        },
      );
    },
  );

  it("distinguishes the trusted search-only release from a same-name third-party registration", () => {
    const owner = {
      id: "tavily",
      packageName: "@openclaw/tavily-plugin",
      origin: "bundled" as const,
    };
    expect(fetchHistory.classifyUnrankedWebFetchHistory("tavily", owner)).toBe("introduced");
    expect(fetchHistory.classifyUnrankedWebFetchHistory("different", owner)).toBe("unknown");
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory("tavily", { ...owner, origin: "config" }),
    ).toBe("unknown");
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory("tavily", { ...owner, packageName: "other" }),
    ).toBe("unknown");
  });
  it("admits a declared unranked reader only for matching installed source and dependency closure", () => {
    const { owner, digest, prior, install, closure } = retainedReaderFixture();
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory("reader", owner, digest, prior, install),
    ).toBe("unknown");
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory(
        "reader",
        owner,
        digest,
        prior,
        install,
        "d".repeat(64),
      ),
    ).toBe("unknown");
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory(
        "reader",
        owner,
        digest,
        prior,
        install,
        closure,
      ),
    ).toBe("verified");
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory(
        "reader",
        owner,
        "b".repeat(64),
        prior,
        install,
        closure,
      ),
    ).toBe("unknown");
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory("other", owner, digest, prior, install, closure),
    ).toBe("unknown");
    expect(
      fetchHistory.classifyUnrankedWebFetchHistory(
        "reader",
        owner,
        digest,
        prior,
        {
          ...install,
          integrity: "changed",
        },
        closure,
      ),
    ).toBe("unknown");
  });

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

  it("preserves the observed v2026.12.19 ranked winner on first upgrade", async () => {
    const result = await preserveLegacyWebFetchProvider(
      { meta: { lastTouchedVersion: "2026.12.19" } },
      { FIRECRAWL: "release-fixture" },
      "2026.12.19",
    );
    expect(result.config.tools?.web?.fetch?.provider).toBe("firecrawl");
    expect(result.changes).toHaveLength(1);
  });

  it("keeps an unavailable saved preference and identifies the verified legacy alternative", async () => {
    const config = { ...legacy, tools: { web: { fetch: { provider: "removed-plugin" } } } };
    const result = await preserveLegacyWebFetchProvider(config, env);
    expect(result.config).toBe(config);
    expect(result.changes).toEqual([]);
    expect(result.warnings?.[0]).toMatch(
      /removed-plugin.*unavailable.*early.*tools.web.fetch.provider/i,
    );
    expect(await webFetchRepairRefusal(config, env)).toBe(result.warnings?.[0]);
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
    { meta: { lastTouchedVersion: "2026.12.20" } },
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
