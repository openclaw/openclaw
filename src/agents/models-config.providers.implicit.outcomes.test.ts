import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveApiKeyForProvider } from "../plugin-sdk/provider-auth-runtime.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog.types.js";
import type { ProviderPlugin } from "../plugins/types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { planModelsJsonForTest } from "./models-config.plan.test-support.js";
import {
  prepareImplicitProviderStaticCatalog,
  resolveImplicitProviders,
} from "./models-config.providers.implicit.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "./plugin-model-catalog.js";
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

it("offers media profiles to chat discovery only for shared endpoints or explicit sharing", async () => {
  await withOpenClawTestState(
    { label: "shared-media", env: { OPENAI_API_KEY: undefined, OPENAI_BASE_URL: undefined } },
    async (state) => {
      const profile = "openai:shared";
      const media = { provider: "openai", profile, baseUrl: "https://media.example.test/v1" };
      const discover = async (config: OpenClawConfig) => {
        const observed: { profileId?: string; discoveryApiKey?: string }[] = [];
        fixture.providers = [
          plugin("openai", "simple", async (ctx) => {
            const { profileId, discoveryApiKey } = ctx.resolveProviderAuth("openai");
            observed.push({ profileId, discoveryApiKey });
            return null;
          }),
        ];
        await resolveImplicitProviders({
          agentDir: state.agentDir(),
          env: state.env,
          config,
          authStore: {
            version: 1,
            profiles: { [profile]: createApiKeyCredential("openai", "synthetic-shared") },
          },
        });
        return observed;
      };
      const shared = [{ profileId: profile, discoveryApiKey: "synthetic-shared" }];
      const tools = { media: { models: [media] } };
      expect(await discover({ tools })).toEqual([
        { profileId: undefined, discoveryApiKey: undefined },
      ]);
      expect(await discover({ tools, auth: { order: { openai: [profile] } } })).toEqual(shared);
      const platform = { ...media, baseUrl: "https://api.openai.com/v1/" };
      expect(await discover({ tools: { media: { models: [media, platform] } } })).toEqual(shared);
      expect(
        await discover({
          agents: { defaults: { model: "openai/gpt-5.5" } },
          tools: { media: { models: [{ provider: "openai", profile, capabilities: ["audio"] }] } },
        }),
      ).toEqual(shared);
    },
  );
});

it("does not offer audio-only credentials to chat catalog hooks", async () => {
  await withOpenClawTestState(
    {
      label: "audio-catalog-scope",
      env: { OPENAI_API_KEY: undefined, BYTEPLUS_API_KEY: undefined },
    },
    async (state) => {
      const config = {
        auth: { order: { "byteplus-plan": [] } },
        tools: {
          media: {
            models: [
              { provider: "openai", profile: "audio", capabilities: ["audio" as const] },
              { provider: "byteplus", profile: "byteplus:audio", capabilities: ["audio" as const] },
            ],
          },
        },
      };
      const authStore = {
        version: 1 as const,
        profiles: {
          audio: createApiKeyCredential("openai", "synthetic-audio"),
          chat: createApiKeyCredential("openai", "synthetic-chat"),
          "byteplus:audio": createApiKeyCredential("byteplus", "synthetic-audio"),
          "byteplus:chat": createApiKeyCredential("byteplus", "synthetic-chat"),
        },
      };
      const stored = { ...authStore, order: { openai: ["deleted"] } };
      await state.writeAuthProfiles(stored);
      const run = vi.fn<Catalog["run"]>(async (ctx) => {
        expect(ctx.resolveProviderApiKey("openai")).toMatchObject({ profileId: "chat" });
        expect(ctx.resolveProviderAuth("openai")).toMatchObject({ profileId: "chat" });
        const params = { provider: "openai", cfg: ctx.config, agentDir: ctx.agentDir };
        const chat = { profileId: "chat", mode: "api-key" };
        await expect(resolveApiKeyForProvider({ ...params, store: stored })).resolves.toMatchObject(
          chat,
        );
        await expect(resolveApiKeyForProvider(params)).resolves.toMatchObject(chat);
        await expect(
          resolveApiKeyForProvider({ ...params, provider: "byteplus-plan", store: authStore }),
        ).rejects.toMatchObject({ code: "missing-provider-auth", provider: "byteplus-plan" });
        return { provider: catalog("Chat") };
      });
      fixture.providers = [plugin("openai", "simple", run)];
      const providers = await resolveImplicitProviders({
        config,
        authStore,
        agentDir: state.agentDir(),
        env: state.env,
      });
      expect(run).toHaveBeenCalledOnce();
      await run.mock.results[0]!.value;
      expect(providers?.openai?.models).toContainEqual(
        expect.objectContaining({ id: "shared", name: "Chat" }),
      );
      await expect(
        resolveApiKeyForProvider({
          provider: "openai",
          cfg: config,
          store: stored,
          agentDir: state.agentDir(),
        }),
      ).resolves.toMatchObject({ profileId: "audio", mode: "api-key" });
    },
  );
});

it.each([
  "unavailable",
  "static-fallback",
  "ready",
  "auth-rejected",
  "profile-unavailable",
] as const)(
  "keeps saved audio only during an unavailable same-route discovery (%s)",
  async (status) => {
    await withOpenClawTestState({ label: "catalog-audio-reopen" }, async (state) => {
      const id = "fixture";
      const baseUrl = "https://fixture.invalid/v1";
      const api = "openai-completions" as const;
      const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id,
            providers: [id],
            modelCatalog: {
              providers: { [id]: { baseUrl, api, models: [] } },
              discovery: { [id]: "refreshable" },
            },
          },
        ],
      });
      fixture.providers = [
        plugin(
          id,
          "simple",
          async () => {
            if (status === "static-fallback") {
              throw new Error("offline");
            }
            return {
              providers: {},
              outcomes: [
                status === "profile-unavailable"
                  ? { provider: id, status: "unavailable", profileId: "fixture:other" }
                  : { provider: id, status },
              ],
            };
          },
          {
            pluginId: id,
            ...(status === "static-fallback"
              ? {
                  staticCatalog: {
                    run: async () => ({
                      provider: { baseUrl, api, models: [modelDefinition("voice")] },
                    }),
                  },
                }
              : {}),
          },
        ),
      ];
      const sparse = modelDefinition("voice");
      Reflect.deleteProperty(sparse, "input");
      const config = {
        baseUrl,
        api,
        models: [
          sparse,
          modelDefinition("text", { input: ["text"] }),
          { ...sparse, id: "moved", baseUrl: "https://other.invalid/v1" },
        ],
      };
      const saved = {
        baseUrl,
        api,
        models: config.models.map((m) => modelDefinition(m.id, { input: ["text", "audio"] })),
      };
      const result = await planModelsJsonForTest({
        cfg: { models: { providers: { [id]: config } } },
        agentDir: state.agentDir(),
        env: state.env,
        authStore: discovery().authStore,
        pluginMetadataSnapshot,
        providerDiscoveryProviderIds: [id],
        pluginCatalogs: [
          {
            pluginId: id,
            contents: JSON.stringify({
              generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
              providers: { [id]: saved },
            }),
          },
        ],
      });
      if (result.action !== "write") {
        throw new Error("Expected a catalog plan");
      }
      const rows = JSON.parse(Object.values(result.pluginCatalogWrites ?? {})[0] ?? "{}").providers
        .fixture.models;
      expect(
        rows
          .filter((row: { input?: string[] }) => row.input?.includes("audio"))
          .map((row: { id: string }) => row.id),
      ).toEqual(status === "unavailable" || status === "static-fallback" ? ["voice"] : []);
    });
  },
);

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
      provider: { ...catalog("Learned", "listed"), api: "openai-completions" },
    });
    const sibling = vi.fn<Catalog["run"]>().mockResolvedValue(null);
    fixture.providers = [
      plugin("canonical", "simple", run, { pluginId }),
      plugin("sibling", "simple", sibling, { pluginId }),
    ];
    const { config, authStore } = discovery();
    const input = { agentDir: state.agentDir(), config, env: state.env };
    const { value } = await captureProviderCatalogExpiries(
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
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.parse(value.pluginCatalogs[0]!.contents).providers.canonical.models).toMatchObject([
      { id: "listed" },
    ]);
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
