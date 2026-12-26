import { writeFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { stampConfigWriteMetadata } from "../../../config/io.meta.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { PluginWebFetchProviderEntry } from "../../../plugins/web-provider-types.js";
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

const legacy = { meta: { lastTouchedVersion: "2026.12.16" } };
const env = { EARLY: "fixture" };
describe("legacy fetch choices", () => {
  beforeEach(() => {
    resolveProviders.mockReset().mockResolvedValue([entry("early", 40), entry("late", 80)]);
  });
  it.each([{}, env, { EARLY: "fixture", LATE: "fixture" }])(
    "does not infer the previous recipient or its absence from current keys (%j)",
    async (keys) => {
      const plan = await preserveLegacyWebFetchProvider(legacy, keys, "2026.12.16");
      expect(plan.config).toBe(legacy);
      expect(plan.changes).toEqual([]);
      expect(plan.warnings?.[0]).toMatch(
        /cannot verify.*built-in.*hosted.*config set.*config unset/is,
      );
    },
  );
  it.each([
    ["config", { meta: { lastTouchedVersion: "2026.12.21" } }, null],
    ["state", {}, "2026.12.21"],
  ] as const)(
    "recognizes the released .21 %s writer on a later build",
    async (_source, cfg, writer) => {
      const plan = await preserveLegacyWebFetchProvider(cfg, env, writer);
      expect(plan.config).toBe(cfg);
      expect(plan.changes).toEqual([]);
      expect(plan.warnings?.[0]).toMatch(/cannot verify.*config set.*config unset/is);
      expect(await webFetchRepairRefusal(cfg, env, writer, vi.fn())).toContain(
        "config set tools.web.fetch.provider early",
      );
    },
  );
  it.each(["", "  "])(
    "does not upgrade a blank selection into permission for a new recipient (%j)",
    async (provider) => {
      const config = { ...legacy, tools: { web: { fetch: { provider, maxChars: 333 } } } };
      expect((await preserveLegacyWebFetchProvider(config, env)).config).toBe(config);
    },
  );
  it("does not read ranks or fetch credentials to select a recipient in Doctor", async () => {
    const reader = entry("reader");
    Object.defineProperty(reader, "autoDetectOrder", {
      get() {
        throw new Error("read live order");
      },
    });
    reader.getConfiguredCredentialValue = () => {
      throw new Error("read credential");
    };
    resolveProviders.mockResolvedValue([reader]);
    expect((await preserveLegacyWebFetchProvider(legacy, env, "2026.12.16")).config).toBe(legacy);
  });
  it.each([true, false])(
    "preserves an available saved choice after its key disappears (completed: %s)",
    async (completed) => {
      const cfg: OpenClawConfig = {
        meta: completed ? { ...legacy.meta, migrations: { webFetchProvider: true } } : legacy.meta,
        tools: { web: { fetch: { provider: "early" } } },
      };
      expect(await preserveLegacyWebFetchProvider(cfg, {})).toEqual({ config: cfg, changes: [] });
    },
  );
  it.each([true, false])(
    "never replaces an unavailable saved ID and blocks managed admission even without a current credential (completed: %s)",
    async (completed) => {
      const cfg: OpenClawConfig = {
        meta: completed ? { ...legacy.meta, migrations: { webFetchProvider: true } } : legacy.meta,
        tools: { web: { fetch: { provider: "absent" } } },
      };
      const result = await preserveLegacyWebFetchProvider(cfg, {});
      expect(result.config).toBe(cfg);
      expect(result.warnings?.[0]).toMatch(
        /saved fetch provider "absent" is unavailable.*config set.*config unset/is,
      );
      expect(await webFetchRepairRefusal(cfg, {}, "2026.12.16", vi.fn())).toMatch(
        /absent.*installed CLI/is,
      );
    },
  );
  it("records fresh evaluation once without pinning a key added later", async () => {
    const plan = await preserveLegacyWebFetchProvider({}, {}, null, true);
    expect(plan.config.meta?.migrations?.webFetchProvider).toBe(true);
    expect(plan.config.tools?.web?.fetch?.provider).toBeUndefined();
    expect((await preserveLegacyWebFetchProvider(plan.config, env)).config).toBe(plan.config);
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

  it.each([
    {},
    { meta: { lastTouchedVersion: "2026.12.22" } },
    { meta: { lastTouchedVersion: "not-a-version" } },
    { meta: { lastTouchedVersion: "2099.1.1" } },
    stampConfigWriteMetadata({}, VERSION, null),
    { ...legacy, tools: { web: { fetch: { enabled: false } } } },
    {
      meta: { ...legacy.meta, migrations: { webFetchProvider: true } },
      tools: { web: { fetch: { provider: "  " } } },
    },
    { ...legacy, plugins: { enabled: false } },
  ] satisfies OpenClawConfig[])(
    "does not discover or select a provider for an ineligible config",
    async (config) => {
      expect((await preserveLegacyWebFetchProvider(config, env, null)).config).toBe(config);
      expect(resolveProviders).not.toHaveBeenCalled();
    },
  );
});

it.each([
  "search-only",
  "fetch",
  "different fetch",
  "no inventory",
  "shared env",
  "fetch-only env",
] as const)(
  "uses prior owned capability declarations for managed admission, not a vendor ID (%s)",
  async (kind) => {
    const [{ createOwnedInstance }, indexStore, { createInstalledPluginIndex }] = await Promise.all(
      [
        import("../../../plugins/plugin-instance.test-support.js"),
        import("../../../plugins/installed-plugin-index-store.js"),
        import("../../../plugins/test-helpers/installed-plugin-index.js"),
      ],
    );
    const { instance, record } = createOwnedInstance("reader", "global");
    record.packageName = "@fixture/reader";
    const base = createInstalledPluginIndex();
    const declared = {
      channels: [],
      channelConfigs: [],
      providers: [],
      modelCatalogProviders: [],
      modelSupportPrefixes: [],
      modelSupportPatterns: [],
      autoEnableProviderIds: [],
      commandAliases: [],
      contracts: {
        webSearchProviders: ["reader-search"],
        webFetchProviders:
          kind === "fetch" ? ["reader"] : kind === "different fetch" ? ["other"] : [],
      },
    };
    for (const row of base.plugins) {
      Object.assign(row, {
        enabled: true,
        pluginId: "reader",
        origin: "global",
        packageName: record.packageName,
        contributions: declared,
      });
    }
    const get = vi
      .spyOn(indexStore, "readCurrentInstalledPluginIndex")
      .mockResolvedValue(
        kind === "no inventory" ? null : { ...base, hostContractVersion: "2026.12.16" },
      );
    try {
      const reader = entry("reader");
      reader.credentialPath = "plugins.entries.reader.config.apiKey";
      const { createWebSearchTestProvider } =
        await import("../../../test-utils/web-provider-runtime.test-helpers.js");
      const searchModule = await import("../../../plugins/web-search-providers.runtime.js");
      const search = createWebSearchTestProvider({
        id: "reader-search",
        pluginId: "reader",
        credentialPath: reader.credentialPath,
      });
      search.envVars = ["SHARED_KEY"];
      const searches = vi
        .spyOn(searchModule, "resolvePluginWebSearchProvidersAsync")
        .mockResolvedValue([search]);
      onTestFinished(() => searches.mockRestore());
      reader.envVars = ["SHARED_KEY", "FETCH_ONLY_KEY"];
      const fixtureEnv: NodeJS.ProcessEnv =
        kind === "shared env"
          ? { SHARED_KEY: "fixture" }
          : kind === "fetch-only env"
            ? { FETCH_ONLY_KEY: "fixture" }
            : {};
      reader.getConfiguredCredentialValue = () =>
        kind.endsWith("env") ? undefined : "shared-fixture";
      reader.createTool = instance.wrap(reader.createTool);
      resolveProviders.mockResolvedValue([reader]);
      const notice = vi.fn();
      const refusal = await webFetchRepairRefusal(legacy, fixtureEnv, "2026.12.16", notice);
      if (kind === "search-only" || kind === "shared env") {
        expect(refusal).toBeUndefined();
        expect(notice).toHaveBeenCalledOnce();
      } else {
        expect(refusal).toContain("config set tools.web.fetch.provider reader");
        expect(notice).not.toHaveBeenCalled();
      }
      expect((await preserveLegacyWebFetchProvider(legacy, {}, "2026.12.16")).config).toBe(legacy);
    } finally {
      get.mockRestore();
      await instance.dispose();
    }
  },
);
it.each([
  [true, true, true],
  [false, true, true],
  [false, false, true],
  [true, false, false],
] as const)(
  "checks a disappeared historical fetch registration before pinning stock (formerly enabled: %s, stock indexed: %s, former declaration retained: %s)",
  async (enabled, stockIndexed, declarationRetained) => {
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
          OPENCLAW_COMPATIBILITY_HOST_VERSION: VERSION,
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
        const prior = {
          pluginId: "former-winner",
          contributions: {
            channels: [],
            channelConfigs: [],
            providers: [],
            modelCatalogProviders: [],
            modelSupportPrefixes: [],
            modelSupportPatterns: [],
            autoEnableProviderIds: [],
            commandAliases: [],
            contracts: { webFetchProviders: ["former-winner"] },
          },
        };
        const index = createInstalledPluginIndex();
        await writePersistedInstalledPluginIndex(
          {
            ...index,
            hostContractVersion: "2026.12.19",
            plugins: index.plugins.flatMap((row) =>
              [
                {
                  ...row,
                  ...prior,
                  enabled,
                  contributions: {
                    ...prior.contributions,
                    contracts: { webFetchProviders: declarationRetained ? [prior.pluginId] : [] },
                  },
                },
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
        if (enabled && declarationRetained) {
          expect(result.config).toBe(config);
          expect(result.warnings?.[0]).toMatch(
            /cannot verify.*former-winner.*config set.*config unset/is,
          );
        } else {
          expect(result.config).toBe(config);
          expect(result.warnings?.[0]).toMatch(/cannot verify.*config set.*config unset/is);
        }
      },
    );
  },
);
