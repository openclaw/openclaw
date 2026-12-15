import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import * as transport from "../infra/net/fetch-guard.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog.types.js";
import type { ProviderPlugin } from "../plugins/types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { mergeProviders } from "./models-config.merge.js";
import {
  prepareImplicitProviderStaticCatalog,
  resolveImplicitProviders,
} from "./models-config.providers.implicit.js";
import { prepareAgentCatalogSource } from "./prepared-model-runtime.scoped-catalog.js";

const fixture = vi.hoisted(() => ({ providers: new Array<ProviderPlugin>() }));
vi.mock("../plugins/provider-discovery.runtime.js", () => ({
  resolvePluginDiscoveryProvidersRuntime: () => fixture.providers,
}));

const catalog = (name: string, id = "shared") => ({
  baseUrl: "https://catalog.example.invalid/v1",
  models: [modelDefinition(id, { name, reasoning: false, contextWindow: 32768, maxTokens: 4096 })],
});
type Catalog = NonNullable<ProviderPlugin["catalog"]>;
const plugin = (
  id: string,
  order: Catalog["order"],
  run: Catalog["run"],
  fields: Partial<ProviderPlugin> = {},
): ProviderPlugin => ({ id, label: id, auth: [], ...fields, catalog: { order, run } });
const discovery = () => ({ config: {}, authStore: { version: 1 as const, profiles: {} } });

it.each([200, 403])("keeps custom HTTP %i separate from plugin inventory", async (status) => {
  await withOpenClawTestState({ label: "custom-catalog" }, async (state) => {
    const custom = {
      baseUrl: "http://127.0.0.1:8080/v1",
      api: "openai-completions" as const,
      auth: "none" as const,
      models: [
        modelDefinition("local"),
        modelDefinition("pinned", {
          contextWindow: 131_072,
          compat: { supportedReasoningEfforts: ["low"] },
        }),
      ],
      timeoutSeconds: 10,
      headers: { "x-fixture": "source" },
    };
    using send = vi.spyOn(transport, "fetchWithSsrFGuard").mockImplementation(async () => ({
      response: Response.json({ data: [{ id: "local", context_length: 524_288 }] }, { status }),
      finalUrl: custom.baseUrl + "/models",
      release: async () => undefined,
    }));
    const outcomes: ProviderCatalogOutcome[] = [];
    const alias = {
      ...custom,
      baseUrl: "http://127.0.0.1:8081/v1",
      models: [modelDefinition("old")],
    };
    const resolved = { ...custom, headers: { "x-fixture": "prepared" } };
    const declared = { Custom: alias, custom, Other: catalog("Other") };
    const run = vi.fn<Catalog["run"]>().mockResolvedValue(null);
    fixture.providers = [plugin("cloud", "simple", run, { pluginId: "custom" })];
    const discover = () =>
      resolveImplicitProviders({
        ...discovery(),
        config: { models: { providers: declared } },
        pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
          plugins: [
            {
              id: "custom",
              providers: ["cloud", "other"],
              providerEndpoints: [
                { endpointClass: "openai-public", hosts: ["catalog.example.invalid"] },
              ],
            },
          ],
        }),
        agentDir: state.agentDir(),
        env: state.env,
        explicitProviders: declared,
        discoveryAuthConfig: { models: { providers: { Custom: alias, custom: resolved } } },
        providerDiscoveryProviderIds: ["custom", "other"],
        onProviderCatalogOutcome: (outcome) => outcomes.push(outcome),
      });
    const { value: providers } = await captureProviderCatalogExpiries(discover, { refresh: true });
    expect.soft(run.mock.calls[0]?.[0].providerIds).toEqual(["other"]);
    expect.soft(run.mock.calls[0]?.[0].config.models?.providers).toEqual(declared);
    expect(outcomes).toEqual([
      status === 200
        ? { provider: "custom", status: "ready" }
        : { provider: "custom", status: "auth-rejected", rejectionScope: "catalog" },
    ]);
    const [sent] = send.mock.calls[0]!;
    expect.soft(sent.url).toBe(custom.baseUrl + "/models");
    expect.soft(mergeProviders({ implicit: providers, explicit: declared }).custom).toEqual(custom);
    expect.soft(providers?.custom).toBeUndefined();
    expect.soft(sent.timeoutMs).toBe(10_000);
    expect(new Headers(sent.init?.headers).get("x-fixture")).toBe("prepared");
    await captureProviderCatalogExpiries(() => captureProviderCatalogExpiries(discover), {
      refresh: true,
      providerIds: ["custom"],
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it("refreshes the canonical hook for a manifest-only alias offline", async () => {
  await withOpenClawTestState({ label: "offline-catalog-alias" }, async (state) => {
    const pluginId = "catalog-owner";
    const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: pluginId,
          providers: ["canonical", "sibling"],
          modelCatalog: { aliases: { alias: { provider: "canonical" } } },
        },
      ],
    });
    const run = vi.fn<Catalog["run"]>().mockResolvedValue({
      provider: { ...catalog("learned"), api: "openai-completions" },
    });
    const sibling = vi.fn<Catalog["run"]>().mockResolvedValue(null);
    fixture.providers = [
      plugin("canonical", "simple", run, { pluginId }),
      plugin("sibling", "simple", sibling, { pluginId }),
    ];
    const { config, authStore } = discovery();
    const input = { agentDir: state.agentDir(), config, env: state.env };
    await captureProviderCatalogExpiries(
      () =>
        prepareAgentCatalogSource(
          { input, env: state.env, providerIds: ["canonical", "sibling"] },
          { pluginMetadataSnapshot },
          "live",
          false,
          { authStore },
        ),
      { refresh: true, providerIds: ["alias"] },
    );
    expect(run.mock.calls.map(([ctx]) => ctx.providerIds)).toEqual([["canonical"]]);
    expect(sibling).not.toHaveBeenCalled();
  });
});

it("keeps canonical outcome authority when only its alias is selected", async () => {
  await withOpenClawTestState({ label: "implicit-catalog-outcomes" }, async (state) => {
    const failure: ProviderCatalogOutcome = { provider: "canonical", status: "unavailable" };
    fixture.providers = [
      plugin(
        "canonical",
        "profile",
        async (ctx) => {
          expect(ctx.providerIds).toEqual(["alias"]);
          return {
            provider: { ...catalog("learned", "learned"), api: "openai-completions" },
            outcomes: [failure, { provider: "sibling", status: "auth-rejected" }],
          };
        },
        { pluginId: "catalog-owner", aliases: ["alias"], hookAliases: ["sibling"] },
      ),
    ];
    const outcomes: ProviderCatalogOutcome[] = [];
    const providers = await resolveImplicitProviders({
      agentDir: state.agentDir(),
      env: state.env,
      ...discovery(),
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "catalog-owner",
            providers: ["canonical", "alias", "sibling"],
            modelCatalog: { aliases: { alias: { provider: "canonical" } } },
          },
        ],
      }),
      providerDiscoveryProviderIds: ["alias"],
      onProviderCatalogOutcome: (outcome) => outcomes.push(outcome),
    });
    expect(Object.keys(providers ?? {})).toEqual(["alias"]);
    expect(outcomes).toEqual([failure]);
  });
});

it("preserves merge order across bounded concurrent catalogs", async ({ signal }) => {
  await withOpenClawTestState({ label: "concurrent-catalogs" }, async (state) => {
    vi.useFakeTimers();
    const entered = createDeferred();
    const delays = [60, 50, 40, 10, 10, 10];
    const discoveryDurationMs = delays.reduce((total, delay) => total + delay, 0);
    const finished: number[] = [];
    const outcomes: ProviderCatalogOutcome[] = [];
    const started: number[] = [];
    let active = 0;
    let peak = 0;
    fixture.providers = delays.map((delay, index) =>
      plugin(`provider-${index}`, "simple", async () => {
        started.push(index);
        peak = Math.max(peak, ++active);
        entered.resolve();
        await new Promise((resolve) => {
          setTimeout(resolve, delay);
        });
        active--;
        finished.push(index);
        return {
          providers: {
            within: catalog(`provider-${index}`),
            between: catalog(`provider-${index}`),
          },
          outcomes: [{ provider: "within", profileId: String(index), status: "ready" }],
        };
      }),
    );
    fixture.providers.push(
      plugin("late", "late", async () => {
        expect(active).toBe(0);
        return { providers: { between: catalog("late") } };
      }),
    );
    const operation = resolveImplicitProviders({
      agentDir: state.agentDir(),
      env: state.env,
      ...discovery(),
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
      onProviderCatalogOutcome: (outcome) => outcomes.push(outcome),
    });
    try {
      await withinTest(
        awaitGateBeforeSettlement(entered.promise, operation, "Catalogs must start"),
        signal,
      );
      await vi.advanceTimersByTimeAsync(discoveryDurationMs);
      const providers = await operation;
      expect(peak).toBe(4);
      expect(started).toEqual([0, 1, 2, 3, 4, 5]);
      expect(finished).toEqual([3, 4, 5, 2, 1, 0]);
      expect(outcomes.map(({ profileId }) => profileId)).toEqual(["0", "1", "2", "3", "4", "5"]);
      expect(providers).toMatchObject({
        within: { models: [{ name: "provider-0" }] },
        between: { models: [{ name: "late" }] },
      });
    } finally {
      await vi.advanceTimersByTimeAsync(discoveryDurationMs);
      vi.useRealTimers();
      await operation;
    }
  });
});

it.each([false, true])(
  "reports a failed static catalog as unavailable (prepared=%s)",
  async (prepared) => {
    await withOpenClawTestState({ label: "static-catalog-failure" }, async (state) => {
      const staticOnly = (
        id: string,
        run: () => Promise<{ provider: ReturnType<typeof catalog> }>,
      ) => ({ id, label: id, auth: [], pluginId: id, staticCatalog: { run } }) as ProviderPlugin;
      fixture.providers = [
        staticOnly("broken", async () => {
          throw new Error("static catalog bug");
        }),
        staticOnly("healthy", async () => ({
          provider: { ...catalog("Healthy"), api: "openai-completions" },
        })),
      ];
      const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          { id: "broken", providers: ["broken"] },
          { id: "healthy", providers: ["healthy"] },
        ],
      });
      const outcomes: ProviderCatalogOutcome[] = [];
      const providers = await resolveImplicitProviders({
        agentDir: state.agentDir(),
        env: state.env,
        ...discovery(),
        pluginMetadataSnapshot,
        ...(prepared
          ? {
              preparedStaticProviderCatalog: await prepareImplicitProviderStaticCatalog({
                config: {},
                env: state.env,
                pluginMetadataSnapshot,
              }),
            }
          : {}),
        onProviderCatalogOutcome: (outcome) => outcomes.push(outcome),
      });
      expect(Object.keys(providers ?? {})).toEqual(["healthy"]);
      expect(outcomes).toEqual([{ provider: "broken", status: "unavailable" }]);
    });
  },
);

it.each([false, true])(
  "reports a failed shared static hook for its selected identity (prepared=%s)",
  async (prepared) => {
    await withOpenClawTestState({ label: "static-family-failure" }, async (state) => {
      fixture.providers = [
        {
          id: "family",
          label: "family",
          auth: [],
          pluginId: "family-owner",
          hookAliases: ["family-plan"],
          staticCatalog: {
            run: async () => {
              throw new Error("static catalog bug");
            },
          },
        },
      ];
      const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [{ id: "family-owner", providers: ["family", "family-plan"] }],
      });
      const outcomes: ProviderCatalogOutcome[] = [];
      await resolveImplicitProviders({
        agentDir: state.agentDir(),
        env: state.env,
        ...discovery(),
        pluginMetadataSnapshot,
        providerDiscoveryProviderIds: ["family-plan"],
        ...(prepared
          ? {
              preparedStaticProviderCatalog: await prepareImplicitProviderStaticCatalog({
                config: {},
                env: state.env,
                pluginMetadataSnapshot,
                providerDiscoveryProviderIds: ["family-plan"],
              }),
            }
          : {}),
        onProviderCatalogOutcome: (outcome) => outcomes.push(outcome),
      });
      expect(outcomes).toEqual([{ provider: "family-plan", status: "unavailable" }]);
    });
  },
);
