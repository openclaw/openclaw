import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stampConfigWriteMetadata } from "../../../config/io.meta.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { hashJson } from "../../../plugins/installed-plugin-index-hash.js";
import * as fetchHistory from "../../../plugins/installed-web-fetch-history.js";
import type { PluginWebFetchProviderEntry } from "../../../plugins/web-provider-types.js";
import { useHistoricalFetchOrders } from "../../../test-utils/historical-fetch-orders.test-helpers.js";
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

function retainedReaderFixture(
  id = "reader",
  packageName = "@fixture/reader",
  packageVersion = "1.0.0",
) {
  const digest = "a".repeat(64),
    closure = "c".repeat(64),
    owner = {
      id,
      packageName,
      packageVersion,
      rootDir: `/fixture/${id}`,
      origin: "global" as const,
    };
  const install = {
    source: "npm" as const,
    resolvedName: owner.packageName,
    resolvedVersion: owner.packageVersion,
    installPath: owner.rootDir,
    integrity: "synthetic-integrity",
    sourceSnapshotDigests: {
      [id]: { contentDigest: digest, dependencyClosureDigest: closure },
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
      contracts: { webFetchProviders: [id] },
    },
  };
  return {
    owner,
    digest,
    prior,
    install,
    closure,
  };
}

const legacy = { meta: { lastTouchedVersion: "2026.12.16" } };
const env = { EARLY: "first" };

describe("legacy credential-ordered fetch provider migration", () => {
  beforeEach(() => {
    useHistoricalFetchOrders({
      early: 45,
      firecrawl: 50,
      late: 55,
      first: 40,
      second: 60,
      working: 60,
      third: 40,
    });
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

  it("does not pin a lower provider while a higher-ranked file credential is unreadable", async () => {
    await withTempDir("openclaw-fetch-upgrade-", async (dir) => {
      const file = path.join(dir, "refs.json");
      await writeFile(file, "{}", { mode: 0o600 });
      const ref = { source: "file" as const, provider: "fixture", id: "/key" };
      const config = {
        ...legacy,
        plugins: { entries: { first: { config: { apiKey: ref } } } },
        secrets: { providers: { fixture: { source: "file" as const, path: file } } },
      };
      resolveProviders.mockResolvedValue([
        entry("second", 60),
        {
          ...entry("first", 40),
          credentialPath: "plugins.entries.first.config.apiKey",
          getConfiguredCredentialValue: () => ref,
        },
      ]);
      const keys = { SECOND: "usable" };
      const pending = await preserveLegacyWebFetchProvider(config, keys, "2026.12.19");
      expect(pending.config).toBe(config);
      expect(pending.warnings?.[0]).toMatch(/first.*credential.*restore.*doctor --fix/is);
      await writeFile(file, JSON.stringify({ key: "restored" }));
      const pinned = await preserveLegacyWebFetchProvider(config, keys, "2026.12.19");
      expect(pinned.config.tools?.web?.fetch?.provider).toBe("first");
      expect(pinned.config.plugins).toBe(config.plugins);
      expect((await preserveLegacyWebFetchProvider(pinned.config, keys)).config).toBe(
        pinned.config,
      );
      const cold = await preserveLegacyWebFetchProvider(config, keys, VERSION);
      expect(cold.config).toBe(config);
      expect(cold.warnings?.[0]).toMatch(/cannot verify.*config unset tools.web.fetch.provider/is);
    });
  });

  it.each([40, 80])(
    "never runs an executable credential, and only stops if it could win (order %i)",
    async (order) => {
      useHistoricalFetchOrders({ working: 60, external: order });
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
      useHistoricalFetchOrders({ tinyfish: tinyOrder, firecrawl: fireOrder });
      resolveProviders.mockResolvedValue([entry("tinyfish", 0), entry("firecrawl", 999)]);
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
        .spyOn(fetchHistory, "readHistoricalWebFetchRegistrations")
        .mockResolvedValue(
          new Map([
            ["reader", "introduced"],
            ["firecrawl", "eligible"],
          ]),
        );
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
    ["unranked", false, "reader"],
    ["unranked", true, "firecrawl"],
    ["unknown", true, undefined],
  ] as const)(
    "uses release last-place order only for a %s unranked registration (ranked key %s)",
    async (status, rankedKey, expected) => {
      const history = vi
        .spyOn(fetchHistory, "readHistoricalWebFetchRegistrations")
        .mockResolvedValue(
          new Map<string, fetchHistory.HistoricalFetchRegistration>([
            ["reader", status],
            ["firecrawl", 50],
          ]),
        );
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

  it("does not complete or pin a fetch choice with an unreadable prior inventory", async () => {
    vi.spyOn(fetchHistory, "readHistoricalWebFetchRegistrations").mockResolvedValue(null);
    const plan = await preserveLegacyWebFetchProvider(legacy, env, "2026.12.18");
    expect(plan.config).toBe(legacy);
    expect(plan.warnings?.[0]).toMatch(/could not read.*inventory.*config set.*config unset/is);
  });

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
      .spyOn(fetchHistory, "readHistoricalWebFetchRegistrations")
      .mockImplementation(
        async () =>
          new Map([
            [
              "reader",
              fetchHistory.classifyHistoricalWebFetchRegistration(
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
          fetchHistory.classifyHistoricalWebFetchRegistration(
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
    async (credentialSource) => {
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
          if (credentialSource !== "environment") {
            const file = state.path("later-key.json");
            await writeFile(file, JSON.stringify({ key: "new-on-third" }), { mode: 0o600 });
            const ref = { source: "file", provider: "later", id: "/key" };
            const apiKey = credentialSource === "file" ? ref : "later-literal";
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
          const third = await run(VERSION, credentialSource === "environment");
          expect(third.tools?.web?.fetch?.provider).toBeUndefined();
          expect(third.meta?.migrations?.webFetchProvider).toBeUndefined();
        },
      );
    },
  );

  it("uses the released stock declaration, not the current registration, as order proof", () => {
    const { owner, prior } = retainedReaderFixture(
      "firecrawl",
      "@openclaw/firecrawl-plugin",
      "2026.12.18",
    );
    const classify = (
      record: Parameters<typeof fetchHistory.classifyHistoricalWebFetchRegistration>[1],
      previous?: typeof prior,
    ) =>
      fetchHistory.classifyHistoricalWebFetchRegistration(
        "firecrawl",
        record,
        undefined,
        previous,
        undefined,
        undefined,
        "2026.12.19",
      );
    expect(classify({ ...owner, origin: "bundled" })).toBe(50);
    expect(classify(owner)).toBe("unknown");
    const retained = retainedReaderFixture("reader-plugin");
    expect(
      fetchHistory.classifyHistoricalWebFetchRegistration(
        "reader-service",
        retained.owner,
        retained.digest,
        {
          ...retained.prior,
          contributions: {
            ...retained.prior.contributions,
            contracts: { webFetchProviders: ["reader-service"] },
          },
        },
        retained.install,
        retained.closure,
      ),
    ).toBe("unknown");
    expect(classify({ ...owner, origin: "bundled", packageName: "unrelated" })).toBe("unknown");
    expect(classify({ ...owner, origin: "bundled" }, { ...prior, enabled: false })).toBe("unknown");
  });

  it("distinguishes the trusted search-only release from a same-name third-party registration", () => {
    const owner = {
      id: "tavily",
      packageName: "@openclaw/tavily-plugin",
      origin: "bundled" as const,
    };
    expect(fetchHistory.classifyHistoricalWebFetchRegistration("tavily", owner)).toBe("introduced");
    expect(fetchHistory.classifyHistoricalWebFetchRegistration("different", owner)).toBe("unknown");
    expect(
      fetchHistory.classifyHistoricalWebFetchRegistration(
        "tavily",
        owner,
        undefined,
        retainedReaderFixture("tavily").prior,
      ),
    ).toBe("unknown");
    expect(
      fetchHistory.classifyHistoricalWebFetchRegistration("tavily", { ...owner, origin: "config" }),
    ).toBe("unknown");
    expect(
      fetchHistory.classifyHistoricalWebFetchRegistration("tavily", {
        ...owner,
        packageName: "other",
      }),
    ).toBe("unknown");
  });
  it.each([false, true])(
    "does not use a stock provider's live rank when a second declared registration is keyed: %s",
    async (competes) => {
      const stock = entry("stock"),
        other = entry("second");
      for (const candidate of [stock, other]) {
        Object.defineProperty(candidate, "autoDetectOrder", {
          get() {
            throw new Error("unproved rank read");
          },
        });
      }
      resolveProviders.mockResolvedValue([stock, other]);
      const history = vi
        .spyOn(fetchHistory, "readHistoricalWebFetchRegistrations")
        .mockResolvedValue(
          new Map([
            ["stock", "eligible"],
            ["second", "eligible"],
          ]),
        );
      try {
        const result = await preserveLegacyWebFetchProvider(legacy, {
          STOCK: "fixture",
          ...(competes ? { SECOND: "fixture" } : {}),
        });
        expect(result.config.tools?.web?.fetch?.provider).toBe(competes ? undefined : "stock");
        if (competes) {
          expect(result.warnings?.[0]).toMatch(/cannot verify.*order.*config unset/is);
          expect(result.config).toBe(legacy);
        }
      } finally {
        history.mockRestore();
      }
    },
  );

  it.each(["0.1.0", "0.2.0"])(
    "does not infer the earlier order from a changed or refreshed managed receipt (%s)",
    async (version) => {
      const tiny = retainedReaderFixture("tinyfish", "@tiny-fish/openclaw-plugin", version),
        other = retainedReaderFixture("reference-reader");
      const facts = new Map(
        [tiny, other].map((f) => [
          f.owner.id,
          fetchHistory.classifyHistoricalWebFetchRegistration(
            f.owner.id,
            { ...f.owner, packageVersion: f === tiny ? "0.2.0" : f.owner.packageVersion },
            f === tiny && version === "0.1.0" ? "b".repeat(64) : f.digest,
            f.prior,
            f.install,
            f.closure,
          ),
        ]),
      );
      vi.spyOn(fetchHistory, "readHistoricalWebFetchRegistrations").mockResolvedValue(facts);
      resolveProviders.mockResolvedValue([entry("tinyfish", 60), entry("reference-reader", 70)]);
      const config = { meta: { lastTouchedVersion: "2026.12.19" } };
      const plan = await preserveLegacyWebFetchProvider(
        config,
        { TINYFISH: "fixture", "REFERENCE-READER": "fixture" },
        "2026.12.19",
      );
      expect(plan.config).toBe(config);
      expect(plan.warnings?.[0]).toMatch(/cannot verify.*config set.*config unset/is);
    },
  );

  it("recognizes the released official external package without promoting its current receipt to an earlier rank", () => {
    const f = retainedReaderFixture("firecrawl", "@openclaw/firecrawl-plugin", "2026.12.18");
    const owner = { ...f.owner, trustedOfficialInstall: true };
    const classify = (digest: string, closure: string, install = f.install) =>
      fetchHistory.classifyHistoricalWebFetchRegistration(
        "firecrawl",
        owner,
        digest,
        f.prior,
        install,
        closure,
        "2026.12.19",
      );
    expect(classify(f.digest, f.closure)).toBe("eligible");
    expect(classify("b".repeat(64), f.closure)).toBe("unknown");
    expect(classify(f.digest, "d".repeat(64))).toBe("unknown");
    expect(classify(f.digest, f.closure, { ...f.install, integrity: "replaced" })).toBe("unknown");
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

it.each([
  [true, true],
  [false, true],
  [false, false],
] as const)(
  "checks a disappeared historical fetch registration before pinning stock (formerly enabled: %s, stock indexed: %s)",
  async (enabled, stockIndexed) => {
    const { withOpenClawTestState } = await import("../../../test-utils/openclaw-test-state.js");
    const { stageBundledPluginSourceRoot } =
      await import("../../../plugins/test-helpers/vitest-plugin-host-graph.js");
    const { createInstalledPluginIndex } =
      await import("../../../plugins/test-helpers/installed-plugin-index.js");
    const { writePersistedInstalledPluginIndex } =
      await import("../../../plugins/installed-plugin-index-store-write.js");
    const real = await vi.importActual<
      typeof import("../../../plugins/web-fetch-providers.runtime.js")
    >("../../../plugins/web-fetch-providers.runtime.js");
    await withOpenClawTestState(
      {
        label: "disappeared-fetch-winner",
        env: {
          OPENCLAW_BUNDLED_PLUGINS_DIR: stageBundledPluginSourceRoot("firecrawl"),
          OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
          FIRECRAWL_API_KEY: "fixture",
        },
      },
      async (state) => {
        const config = {
          meta: { lastTouchedVersion: "2026.12.19" },
          plugins: { allow: ["firecrawl"], entries: { firecrawl: { enabled: true } } },
        };
        const { prior } = retainedReaderFixture("former-winner");
        const index = createInstalledPluginIndex();
        await writePersistedInstalledPluginIndex(
          {
            ...index,
            hostContractVersion: "2026.12.19",
            plugins: index.plugins.flatMap((row) =>
              [
                { ...row, ...prior, enabled },
                {
                  ...row,
                  ...prior,
                  origin: "bundled" as const,
                  pluginId: "firecrawl",
                  packageName: "@openclaw/firecrawl-plugin",
                  contributions: {
                    ...prior.contributions,
                    contracts: { webFetchProviders: ["firecrawl"] },
                  },
                },
              ].slice(0, stockIndexed ? 2 : 1),
            ),
          },
          { env: state.env },
        );
        const providers = await real.resolvePluginWebFetchProvidersAsync({
          config,
          env: state.env,
        });
        expect(providers.map((p) => p.id)).toEqual(["firecrawl"]);
        resolveProviders.mockResolvedValue(providers);
        const result = await preserveLegacyWebFetchProvider(config, state.env, "2026.12.19");
        if (enabled) {
          expect(result.config).toBe(config);
          expect(result.warnings?.[0]).toMatch(
            /cannot verify.*former-winner.*config set.*config unset/is,
          );
        } else {
          expect(result.config.tools?.web?.fetch?.provider).toBe("firecrawl");
        }
      },
    );
  },
);
