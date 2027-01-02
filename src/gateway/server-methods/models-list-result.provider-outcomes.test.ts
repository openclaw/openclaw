import os from "node:os";
import path from "node:path";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { prepareSharedAuthStoreOwnership } from "../../agents/auth-profiles/path-resolve.async.js";
import {
  clearRuntimeAuthProfileStoreSnapshotCore,
  setRuntimeAuthProfileStoreSnapshot,
} from "../../agents/auth-profiles/runtime-snapshots.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { createModelCatalogDecisions } from "../../agents/model-catalog-decisions.js";
import {
  apiKey,
  model as configuredModel,
} from "../../agents/model-catalog-fixtures.test-support.js";
import { buildPreparedModelCatalogSnapshot } from "../../agents/model-catalog.js";
import { loadSelectedProviderAccountCatalog } from "../../agents/models-config.providers.catalog-context.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "../../agents/plugin-model-catalog.js";
import { createPreparedAccountCatalogAccess } from "../../agents/prepared-model-runtime.catalog-auth.js";
import { markPreparedModelCatalogFull } from "../../agents/prepared-model-runtime.full-catalog.js";
import { createCatalogAttemptReporter } from "../../agents/prepared-model-runtime.publication-events.js";
import { AuthStorage } from "../../agents/sessions/auth-storage.js";
import { ModelRegistry } from "../../agents/sessions/model-registry.js";
import { buildEmbeddedRunnerAssistant } from "../../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createProviderRateLimitRequest } from "../../llm/provider-rate-limit.js";
import { createTestPluginApi } from "../../plugin-sdk/plugin-test-api.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/plugin-test-runtime.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { resolveProviderCatalogFailure } from "../../plugins/provider-catalog-outcome.js";
import {
  clearUserProfileAuthLink,
  connectUserModelAccount,
} from "../../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import { buildModelsListResult, prepareModelsListResult } from "./models-list-result.js";
import {
  createModelsListTestContext,
  modelAuthStore,
  requestModelsList,
  withModelsListState,
} from "./models-list-result.openai-routes.test-support.js";

const metadataSnapshot = createPluginMetadataSnapshotFixture();
const modelConfig: OpenClawConfig = {
  agents: {
    defaults: {
      model: { primary: "openai/gpt-5.6-sol" },
      models: { "openai/*": {}, "openai/gpt-5.6-sol": {} },
    },
  },
};
const openaiModel = {
  id: "gpt-5.6-sol",
  name: "GPT-5.6 Sol",
  provider: "openai",
  api: "openai-responses" as const,
  baseUrl: "https://api.openai.com/v1",
};
function oauth(
  label: string,
  access = `${label}-access-token`,
): AuthProfileStore["profiles"][string] {
  return {
    type: "oauth",
    provider: "openai",
    access,
    refresh: `${label}-refresh-token`,
    expires: Date.now() + 30 * 60_000,
  };
}
const emptyAuthStore = { version: 1, profiles: {} } as const;
const rejectedKey = { type: "api_key" as const, provider: "openai", key: "rejected-api-key" };
const rejected = (profileId: string) => ({
  provider: "openai",
  profileId,
  status: "auth-rejected" as const,
});
type DecisionOptions = Parameters<typeof createModelCatalogDecisions>[0];
function decisions(
  snapshot: DecisionOptions["snapshot"],
  preparedAuthStore: AuthProfileStore = emptyAuthStore,
  cfg = modelConfig,
  preferredProfileId?: string,
) {
  return createModelCatalogDecisions({
    cfg,
    agentId: "main",
    snapshot,
    metadataSnapshot,
    preparedAuthStore,
    preferredProfileId,
  });
}

function preloaded(
  config: OpenClawConfig,
  snapshot: Parameters<typeof createModelCatalogDecisions>[0]["snapshot"],
  catalogProjector: ReturnType<typeof createModelCatalogDecisions>,
  includeDefaultModels?: boolean,
) {
  return {
    source: {
      kind: "gateway" as const,
      context: createModelsListTestContext({
        cfg: config,
        catalog: [],
        preparedAuthStore: emptyAuthStore,
        metadataSnapshot,
      }),
    },
    params: { view: "configured" as const, includeDefaultModels },
    preloadedCatalog: { agentId: "main", config, snapshot },
    preloadedOnly: true,
    catalogProjector,
  };
}

it("discloses failed acquisition scopes on retained configured models", async () => {
  const reporter = createCatalogAttemptReporter(
    {},
    { key: "synthetic", pluginFingerprint: "synthetic", credentials: {} },
    () => true,
  );
  const snapshot = reporter.withRefreshStatus({
    entries: [openaiModel],
    routeVariants: [openaiModel],
    providerOutcomes: [{ provider: "openai", status: "ready" }],
  });
  const projector = decisions(snapshot);
  const prepared = await prepareModelsListResult(preloaded(modelConfig, snapshot, projector));
  const models = prepared.read().models;
  expect(models.length).toBeGreaterThan(0);
  reporter.failed(new Error("private endpoint and credential must not escape"), [
    "openai",
    "private-provider",
  ]);
  reporter.failed(new Error("private native failure"), [], "native");
  expect(prepared.read()).toMatchObject({
    models,
    refreshFailed: true,
    refreshFailures: [
      { acquisition: "provider", provider: "openai" },
      { acquisition: "provider" },
      { acquisition: "native" },
    ],
    providerOutcomes: [{ provider: "openai", status: "ready" }],
  });
  expect(projector.snapshot.refreshFailures).toEqual(snapshot.refreshFailures);
  expect(JSON.stringify(prepared.read())).not.toContain("private");
  const respond = await requestModelsList(
    createModelsListTestContext({
      cfg: modelConfig,
      catalog: [openaiModel],
      catalogComplete: true,
      preparedAuthStore: emptyAuthStore,
      metadataSnapshot,
      catalogDiagnostics: snapshot,
    }),
    { agentId: "main", view: "configured", includeDetails: true },
  );
  expect(respond.mock.calls[0]?.[0]).toBe(true);
  expect(respond.mock.calls[0]?.[1]).toMatchObject({
    refreshFailed: true,
    refreshFailures: prepared.read().refreshFailures,
  });
  expect(JSON.stringify(respond.mock.calls[0]?.[1])).not.toContain("private");
  reporter.published(["openai", "private-provider"], "provider");
  expect(prepared.read()).toMatchObject({
    models,
    refreshFailed: true,
    refreshFailures: [{ acquisition: "native" }],
  });
  reporter.published(undefined, "native");
  expect(prepared.read()).not.toHaveProperty("refreshFailed");
  expect(prepared.read()).not.toHaveProperty("refreshFailures");
  expect(projector.snapshot.refreshFailures).toBeUndefined();
});

it("omits endpoint-shaped acquisition identifiers even from the all view", async () => {
  const reporter = createCatalogAttemptReporter(
    {},
    { key: "synthetic", pluginFingerprint: "synthetic", credentials: {} },
    () => true,
  );
  reporter.failed(new Error("private error"), ["https://private.invalid/account"], "native");
  const context = createModelsListTestContext({
    cfg: {},
    catalog: [],
    catalogComplete: true,
    preparedAuthStore: emptyAuthStore,
    metadataSnapshot,
    catalogDiagnostics: reporter.withRefreshStatus({ entries: [], routeVariants: [] }),
  });
  const respond = await requestModelsList(context, { view: "all", includeDetails: true });
  expect(respond.mock.calls[0]?.[0]).toBe(true);
  expect(respond.mock.calls[0]?.[1]).toMatchObject({
    refreshFailed: true,
    refreshFailures: [{ acquisition: "native" }],
  });
  expect(JSON.stringify(respond.mock.calls[0]?.[1])).not.toContain("private");
});

it.each([false, true])("preserves rejection on refresh failure=%s", async (unavailable) => {
  const reporter = createCatalogAttemptReporter(
    {},
    { key: "synthetic", pluginFingerprint: "synthetic", credentials: {} },
    () => true,
  );
  const providerOutcomes = [
    rejected("openai:chatgpt"),
    ...(unavailable ? [{ provider: "unreachable", status: "unavailable" as const }] : []),
  ];
  const context = createModelsListTestContext({
    cfg: {},
    catalog: [],
    catalogComplete: true,
    preparedAuthStore: emptyAuthStore,
    metadataSnapshot,
    catalogDiagnostics: reporter.withRefreshStatus({
      entries: [],
      routeVariants: [],
      providerOutcomes,
    }),
  });

  await expect(
    buildModelsListResult({ source: { kind: "gateway", context }, params: { view: "all" } }),
  ).resolves.toEqual({
    models: [],
    providerOutcomes,
    ...(unavailable
      ? {
          refreshFailed: true,
          refreshFailures: [{ acquisition: "provider", provider: "unreachable" }],
        }
      : {}),
  });
});

it.each([false, true])(
  "marks API-key rejection unavailable (catalog=%s)",
  async (catalogRejection) => {
    const config = { ...modelConfig, auth: { order: { openai: ["openai:chatgpt"] } } };
    const snapshot = markPreparedModelCatalogFull({
      entries: [openaiModel],
      routeVariants: [openaiModel],
      providerOutcomes: [
        {
          ...rejected("openai:chatgpt"),
          ...(catalogRejection ? { rejectionScope: "catalog" as const } : {}),
        },
      ],
    });
    const projector = decisions(
      snapshot,
      modelAuthStore(
        {
          "openai:chatgpt": rejectedKey,
          "openai:other": oauth("accepted"),
        },
        catalogRejection
          ? {
              "openai:chatgpt": {
                disabledUntil: 2_000_000_000_000,
                disabledReason: "auth_permanent",
              },
            }
          : undefined,
      ),
      config,
      "openai:chatgpt",
    );
    await expect(
      buildModelsListResult({ ...preloaded(config, snapshot, projector, false), agentId: "main" }),
    ).resolves.toEqual({
      models: [
        expect.objectContaining({
          id: "gpt-5.6-sol",
          available: false,
          unavailableReason: "auth-failed",
        }),
      ],
      providerOutcomes: [rejected("openai:chatgpt")],
    });
  },
);

it.each([
  { keyFirst: true, user: "user", workspace: "account", supported: false },
  { keyFirst: false, user: "user", workspace: "account", supported: true },
  { keyFirst: false, user: undefined, workspace: "account", supported: false },
  { keyFirst: false, user: "user", workspace: undefined, supported: false },
  { keyFirst: true, user: "user", workspace: "account", supported: true, owned: true },
  { keyFirst: false, user: "user", workspace: "account", supported: true, published: true },
  { keyFirst: false, user: "user", workspace: "account", supported: false, published: false },
])(
  "checks recording against the selected credential (key first: $keyFirst, user: $user, workspace: $workspace)",
  async ({ keyFirst, user, workspace, supported, owned, published }) => {
    const claims = Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_user_id: user, chatgpt_account_id: workspace },
      }),
    ).toString("base64url");
    const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
    const registry = createEmptyPluginRegistry();
    const { default: codex } = await loadBundledPluginFacade<{
      default: { register(api: ReturnType<typeof createTestPluginApi>): void };
    }>({ pluginId: "codex", artifactBasename: "index.js" });
    const stdio = { transport: "stdio", command: "fixture" };
    const shared = { transport: "websocket", url: "ws://localhost:7100" };
    codex.register(
      createTestPluginApi({
        id: "codex",
        runtime: createPluginRuntimeMock(),
        pluginConfig: { appServer: owned ? shared : stdio },
        registerAgentHarness(harness) {
          registry.agentHarnesses.push({ pluginId: "codex", source: "test", harness });
        },
      }),
    );
    const agentDir = path.join(os.tmpdir(), "models-list-synthetic-recording");
    const tokenRef = { source: "env", provider: "default", id: "SYNTHETIC_CODEX_TOKEN" } as const;
    const token = `fixture.${claims}.fixture`;
    const referenced = { type: "token", provider: "openai", tokenRef } as const;
    const model = { ...openaiModel, input: ["text" as const, "audio" as const] };
    const ctx = createModelsListTestContext({
      agentDir,
      cfg: {
        plugins: { entries: { codex: { config: { appServer: owned ? stdio : shared } } } },
        gateway: { controlUi: { experimental: { audioRecordings: true } } },
        auth: {
          order: {
            openai: keyFirst ? ["openai:key", "openai:chat"] : ["openai:chat", "openai:key"],
          },
        },
        agents: {
          defaults: {
            model: `openai/${model.id}`,
            models: { [`openai/${model.id}`]: { agentRuntime: { id: "codex" } } },
          },
        },
      },
      catalog: [
        model,
        {
          ...model,
          api: "openai-chatgpt-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
        },
      ],
      catalogComplete: true,
      pluginRegistry: registry,
      preparedAuthStore: modelAuthStore({
        "openai:key": { type: "api_key", provider: "openai", key: "fixture" },
        "openai:chat": published === undefined ? oauth("chat", token) : referenced,
      }),
    });
    if (published !== undefined) {
      vi.stubEnv(tokenRef.id, "synthetic-presence-only");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      if (published) {
        await prepareSharedAuthStoreOwnership();
        setRuntimeAuthProfileStoreSnapshot(
          modelAuthStore({ "openai:chat": { ...referenced, token } }),
          agentDir,
        );
        onTestFinished(() => {
          clearRuntimeAuthProfileStoreSnapshotCore(agentDir);
        });
      }
    }
    const response = await requestModelsList(ctx, {
      agentId: "main",
      view: "configured",
      includeDetails: true,
      recordingTarget: { provider: "openai", model: model.id, agentRuntime: "codex" },
    });
    const result = response.mock.calls[0]?.[1];
    expect(result).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({
          id: model.id,
          available: true,
          agentRuntime: expect.objectContaining({ id: "codex" }),
          input: !supported
            ? expect.not.arrayContaining(["audio"])
            : expect.arrayContaining(["audio"]),
        }),
      ]),
      recording: { supported },
    });
  },
);

it.each([
  { discovery: undefined, advertised: true, supported: true },
  { discovery: undefined, advertised: false, supported: false },
  { discovery: "openai:chat", advertised: false, supported: false },
  { discovery: "openai:other", advertised: false, supported: true },
])(
  "checks Codex recording input for the selected subscription (discovery=$discovery, advertised=$advertised)",
  async ({ discovery, advertised, supported }) => {
    const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
    const registry = createEmptyPluginRegistry();
    registry.agentHarnesses.push({
      pluginId: "codex",
      source: "test",
      harness: {
        id: "codex",
        label: "Codex",
        supports: () => ({ supported: true }),
        runAttempt: vi.fn(),
      },
    });
    const route = {
      api: "openai-chatgpt-responses" as const,
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    const model = { ...openaiModel, ...route, input: ["text" as const, "audio" as const] };
    const native = {
      id: model.id,
      name: model.name,
      provider: model.provider,
      nativeRuntime: "codex",
      [Symbol.for("openclaw.internal.native-catalog-profile.v1")]: discovery,
      input: advertised ? model.input : ["text" as const, "image" as const],
    };
    const providerOutcomes = [
      {
        provider: model.provider,
        profileId: "openai:chat",
        status: "ready" as const,
        listedModelIds: [model.id],
        modelAudioInput: { ...route, byModel: { [model.id]: true } },
      },
    ];
    const ctx = createModelsListTestContext({
      cfg: {
        gateway: { controlUi: { experimental: { audioRecordings: true } } },
        agents: {
          defaults: {
            model: `openai/${model.id}`,
            models: { [`openai/${model.id}`]: { agentRuntime: { id: "codex" } } },
          },
        },
      },
      catalog: [model, native],
      catalogDiagnostics: { providerOutcomes },
      catalogComplete: true,
      pluginRegistry: registry,
      preparedAuthStore: modelAuthStore({ "openai:chat": oauth("chat") }),
    });
    const response = await requestModelsList(ctx, {
      agentId: "main",
      view: "configured",
      includeDetails: true,
      recordingTarget: { provider: "openai", model: model.id, agentRuntime: "codex" },
    });
    const result = response.mock.calls[0]?.[1];
    expect(result).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({
          id: model.id,
          available: true,
          agentRuntime: expect.objectContaining({ id: "codex" }),
          input: supported
            ? expect.arrayContaining(["audio"])
            : expect.not.arrayContaining(["audio"]),
        }),
      ]),
    });
    expect(result).toMatchObject({ recording: { supported } });
    expect(JSON.stringify(result)).not.toContain("openai:other");
    const { resolveAttemptProviderInput } = await import("../../agents/model-input.js");
    const attemptInput = (runtime: string) =>
      resolveAttemptProviderInput(
        { ...model, input: ["text"] },
        ctx.getRuntimeConfig(),
        { entries: [model], routeVariants: [native, model], providerOutcomes },
        undefined,
        "openai:chat",
        undefined,
        runtime,
      );
    expect(attemptInput("codex")?.includes("audio") ?? false).toBe(supported);
    expect(attemptInput("openclaw")).toContain("audio");
  },
);

it.each([true, false])(
  "binds recording input to the selected subscription (advertised=%s)",
  async (advertised) => {
    const { resolveAttemptProviderInput } = await import("../../agents/model-input.js");
    const route = {
      api: "openai-chatgpt-responses" as const,
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    const model = { ...openaiModel, ...route, input: ["text" as const] };
    const listing = {
      ...model,
      input: advertised ? ["text" as const] : ["text" as const, "audio" as const],
      ...(advertised ? { inference: { chat: true, audioInput: false } } : {}),
    };
    const snapshot = {
      entries: [listing],
      routeVariants: [listing],
      providerOutcomes: ["openai:a", "openai:b"].map((profileId) => ({
        provider: "openai",
        profileId,
        status: "ready" as const,
        listedModelIds: [model.id],
        modelAudioInput: {
          ...route,
          byModel: { [model.id]: profileId === "openai:b" ? advertised : !advertised },
        },
      })),
    };
    const cfg = {
      ...modelConfig,
      agents: {
        defaults: {
          ...modelConfig.agents?.defaults,
          models: { ["openai/" + model.id]: { agentRuntime: { id: "openclaw" } } },
        },
      },
    };
    const projector = decisions(
      snapshot,
      modelAuthStore({ "openai:a": oauth("a"), "openai:b": oauth("b") }),
      cfg,
      "openai:b",
    );
    const request = preloaded(cfg, snapshot, projector, false);
    for (const includeDetails of [false, true]) {
      const response = await buildModelsListResult({
        ...request,
        params: { ...request.params, includeDetails },
        agentId: "main",
      });
      const choice = response.models.find((m) => m.id === model.id);
      expect(choice).toBeDefined();
      expect(choice?.input?.includes("audio") ?? false).toBe(advertised);
    }
    expect(
      resolveAttemptProviderInput(model, cfg, snapshot, undefined, "openai:b")?.includes("audio") ??
        false,
    ).toBe(advertised);
    const unavailable = [
      { provider: "openai", profileId: "openai:b", status: "unavailable" as const },
    ];
    expect(
      resolveAttemptProviderInput(
        model,
        cfg,
        snapshot,
        undefined,
        "openai:b",
        unavailable,
      )?.includes("audio") ?? false,
    ).toBe(false);
    const { createAccountCatalogOutcomes } =
      await import("../../agents/model-catalog-account-outcomes.js");
    const single = createAccountCatalogOutcomes(
      snapshot.providerOutcomes.filter((row) => row.profileId === "openai:b"),
    );
    single.replace("openai", "openai:b", unavailable);
    expect(
      resolveAttemptProviderInput(
        model,
        cfg,
        { ...snapshot, providerOutcomes: single.outcomes },
        undefined,
        "openai:b",
      )?.includes("audio") ?? false,
    ).toBe(false);
  },
);

it("does not apply one profile rejection to a different selected profile", () => {
  const subscriptionModel = {
    ...openaiModel,
    api: "openai-chatgpt-responses" as const,
    baseUrl: "https://chatgpt.com/backend-api/codex",
  };
  const snapshot = {
    entries: [subscriptionModel],
    routeVariants: [subscriptionModel],
    providerOutcomes: [rejected("openai:rejected")],
  };
  const projector = decisions(
    snapshot,
    modelAuthStore({ "openai:rejected": oauth("rejected"), "openai:accepted": oauth("accepted") }),
    modelConfig,
    "openai:accepted",
  );

  expect(projector.evaluateEntry(subscriptionModel, [subscriptionModel])).toMatchObject({
    availability: true,
    selectedProfileId: "openai:accepted",
  });
});

it("renews only an expired selected account once across concurrent picker reads", async () => {
  const bundled = loadPluginManifest(path.resolve("extensions", "xai"), false);
  assert(bundled.ok);
  const metadata = createPluginMetadataSnapshotFixture({ plugins: [bundled.manifest] });
  const provider = "xai";
  const profileId = "xai:selected";
  const stable = "grok-4.7";
  const beta = "grok-5-beta";
  const route = { api: "openai-responses" as const, baseUrl: "https://api.x.ai/v1" };
  const entries = [{ provider, id: stable, name: stable, ...route }];
  const snapshot = { entries, routeVariants: entries };
  const cfg: OpenClawConfig = { agents: { defaults: { models: { "xai/*": {} } } } };
  const preparedAuthStore = modelAuthStore({
    [profileId]: { type: "api_key", provider, key: "fixture" },
  });
  const accountCatalog = createPreparedAccountCatalogAccess(() => true);
  const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
  const pluginRegistry = createEmptyPluginRegistry();
  let entitled = true;
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  onTestFinished(() => {
    now.mockRestore();
  });
  let failure: 503 | 403 | undefined;
  const discover = vi.fn(async () => {
    if (failure) {
      return {
        providers: {},
        outcomes: [resolveProviderCatalogFailure({ provider, profileId }, failure)],
      };
    }
    const ids = entitled ? [stable, beta] : [stable];
    return {
      provider: { ...route, models: ids.map((id) => configuredModel(id)) },
      outcomes: [
        {
          provider,
          profileId,
          status: "ready" as const,
          listedModelIds: ids,
          ...(entitled ? { listingValidUntil: Date.now() + 60_000 } : {}),
        },
      ],
    };
  });
  pluginRegistry.providers.push({
    pluginId: provider,
    source: "fixture",
    provider: { id: provider, label: "xAI", auth: [], catalog: { run: discover } },
  });
  const read = async (refresh = false, preparedOnly = false) => {
    const projector = createModelCatalogDecisions({
      cfg,
      agentId: "main",
      snapshot,
      metadataSnapshot: metadata,
      preparedAuthStore,
      preferredProfileId: profileId,
      accountCatalog,
      pluginRegistry,
      isCurrent: () => true,
    });
    if (refresh) {
      await projector.prepareSelectedAccountCatalog(() => {}, { refresh: true });
    }
    const result = await buildModelsListResult({
      ...preloaded(cfg, snapshot, projector, false),
      preloadedOnly: false,
      source: {
        kind: "gateway",
        context: createModelsListTestContext({
          cfg,
          catalog: entries,
          preparedAuthStore,
          metadataSnapshot: metadata,
        }),
      },
      params: { view: "configured", authProfileId: profileId, preparedOnly },
      agentId: "main",
    });
    expect(result.models.some((model) => model.id === stable)).toBe(true);
    if (result.providerOutcomes?.some((outcome) => outcome.status === "unavailable")) {
      expect(result.refreshFailed).toBe(true);
      expect(result.refreshFailures).toEqual([{ acquisition: "provider", provider }]);
      const prepared = await projector.prepareSelectedAccountCatalog(() => {}, {});
      expect(Number.isFinite(prepared.listingRenewalAt)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("listingRetryAt");
    } else {
      expect(result.refreshFailed).toBeUndefined();
    }
    return result.models.some((model) => model.id === beta);
  };
  expect(await read()).toBe(false);
  expect(discover).not.toHaveBeenCalled();
  expect(await read(true)).toBe(true);
  expect(await read()).toBe(true);
  now.mockReturnValue(Date.now() + 60_001);
  expect(await read(false, true)).toBe(false);
  expect(discover).toHaveBeenCalledOnce();
  expect(await Promise.all([read(), read()])).toEqual([true, true]);
  expect(discover).toHaveBeenCalledTimes(2);
  entitled = false;
  now.mockReturnValue(Date.now() + 60_001);
  expect(await read()).toBe(false);
  expect(await read()).toBe(false);
  expect(discover).toHaveBeenCalledTimes(3);
  now.mockReturnValue(Date.now() + 120_000);
  entitled = true;
  expect(await read()).toBe(false);
  expect(discover).toHaveBeenCalledTimes(3);
  expect(await read(true)).toBe(true);
  failure = 503;
  now.mockReturnValue(Date.now() + 60_001);
  expect(await Promise.all([read(), read()])).toEqual([false, false]);
  expect(discover).toHaveBeenCalledTimes(5);
  now.mockReturnValue(Date.now() + 29_999);
  expect(await read()).toBe(false);
  expect(discover).toHaveBeenCalledTimes(5);
  now.mockReturnValue(Date.now() + 1);
  expect(await read(false, true)).toBe(false);
  expect(discover).toHaveBeenCalledTimes(5);
  expect(await Promise.all([read(), read()])).toEqual([false, false]);
  expect(discover).toHaveBeenCalledTimes(6);
  failure = undefined;
  expect(await read()).toBe(false);
  now.mockReturnValue(Date.now() + 30_000);
  expect(await Promise.all([read(), read()])).toEqual([true, true]);
  expect(discover).toHaveBeenCalledTimes(7);
  failure = 503;
  expect(await read(true)).toBe(false);
  failure = 403;
  expect(await read(true)).toBe(false);
  now.mockReturnValue(Date.now() + 120_000);
  failure = undefined;
  expect(await read()).toBe(false);
  expect(discover).toHaveBeenCalledTimes(9);
});

it("projects selected-account definitions on switch, capability change and revocation", async () => {
  const bundled = loadPluginManifest(path.resolve("extensions", "xai"), false);
  assert(bundled.ok);
  const metadata = createPluginMetadataSnapshotFixture({ plugins: [bundled.manifest] });
  const provider = "xai";
  const stable = "grok-4.7";
  const beta = "grok-5-beta";
  const route = { api: "openai-responses" as const, baseUrl: "https://api.x.ai/v1" };
  const entries = [{ provider, id: stable, name: stable, ...route }];
  const snapshot = { entries, routeVariants: entries };
  const cfg: OpenClawConfig = { agents: { defaults: { models: { "xai/*": {} } } } };
  const a = "xai:a";
  const b = "xai:b";
  const preparedAuthStore = {
    version: 1,
    profiles: {
      [a]: { type: "api_key", provider, key: "fixture-a" },
      [b]: { type: "api_key", provider, key: "fixture-b" },
    },
  } satisfies AuthProfileStore;
  const accountCatalog = createPreparedAccountCatalogAccess(() => true);
  const publish = async (profileId: keyof typeof preparedAuthStore.profiles, window?: number) => {
    const models = [configuredModel(stable)];
    if (window) {
      models.push(
        configuredModel(beta, beta, {
          reasoning: true,
          contextWindow: window,
          input: window > 256000 ? ["text", "image"] : ["text"],
        }),
      );
    }
    await accountCatalog.acquire({
      profileId,
      credential: preparedAuthStore.profiles[profileId],
      refresh: true,
      allowDiscovery: true,
      load: (assertCurrent) =>
        loadSelectedProviderAccountCatalog({
          provider: {
            id: provider,
            label: "xAI",
            auth: [],
            catalog: {
              run: async (ctx) => ({
                provider: { ...route, models },
                outcomes: [
                  {
                    provider,
                    profileId: ctx.resolveProviderAuth().profileId,
                    status: "ready",
                    listedModelIds: models.map(({ id }) => id),
                    ...(window ? { listingValidUntil: Date.now() + 60000 } : {}),
                  },
                ],
              }),
            },
          },
          providerId: provider,
          profileId,
          authStore: preparedAuthStore,
          config: cfg,
          agentDir: "/unused",
          workspaceDir: "/unused",
          isCurrent: () => true,
          assertCurrent,
        }),
    });
  };
  const read = async (profileId: string) => {
    const projector = createModelCatalogDecisions({
      cfg,
      agentId: "main",
      snapshot,
      metadataSnapshot: metadata,
      preparedAuthStore,
      preferredProfileId: profileId,
      accountCatalog,
    });
    const context = createModelsListTestContext({
      cfg,
      catalog: entries,
      preparedAuthStore,
      metadataSnapshot: metadata,
    });
    const result = await buildModelsListResult({
      ...preloaded(cfg, snapshot, projector, false),
      source: { kind: "gateway", context },
      params: { view: "configured", authProfileId: profileId, includeDetails: true },
      agentId: "main",
    });
    expect(result.models.some((model) => model.id === stable)).toBe(true);
    return result.models.find((model) => model.id === beta);
  };
  await publish(a);
  await publish(b, 576000);
  expect(await read(a)).toBeUndefined();
  expect(await read(b)).toMatchObject({ contextWindow: 576000, input: ["text", "image"] });
  expect(await read(a)).toBeUndefined();
  await publish(a, 256000);
  expect(await read(a)).toMatchObject({ contextWindow: 256000, input: ["text"] });
  expect(await read(b)).toMatchObject({ contextWindow: 576000, input: ["text", "image"] });
  await publish(b);
  expect(await read(b)).toBeUndefined();
  expect(await read(a)).toMatchObject({ contextWindow: 256000, input: ["text"] });
  expect(entries.map((entry) => entry.id)).toEqual([stable]);
});

it("requires current, selected-account evidence for discovery-only picker entries", async () => {
  const bundled = loadPluginManifest(path.resolve("extensions", "xai"), false);
  assert(bundled.ok);
  const metadata = createPluginMetadataSnapshotFixture({ plugins: [bundled.manifest] });
  const beta = "grok-5-beta";
  const stable = "grok-4.7";
  const entries = [stable, beta].map((id) => ({
    provider: "xai",
    id,
    name: id,
    api: "openai-responses" as const,
    baseUrl: "https://api.x.ai/v1",
  }));
  const profileId = "xai:one";
  const other = "xai:two";
  const preparedAuthStore: AuthProfileStore = {
    version: 1,
    profiles: {
      [profileId]: { provider: "xai", type: "api_key", key: "fixture-one" },
      [other]: { provider: "xai", type: "api_key", key: "fixture-two" },
    },
  };
  const ready = {
    provider: "xai",
    profileId,
    status: "ready" as const,
    listedModelIds: [stable, beta],
    listingValidUntil: Date.now() + 60_000,
  };
  for (const [name, providerOutcomes, selected, visible, refreshFailures] of [
    ["listed", [ready], profileId, true],
    ["other account", [ready], other, false],
    ["absent", [], profileId, false],
    ["unknown", [{ ...ready, listedModelIds: undefined }], profileId, false],
    ["expired", [{ ...ready, listingValidUntil: Date.now() - 1 }], profileId, false],
    ["failed with last-good IDs", [{ ...ready, status: "unavailable" }], profileId, false],
    ["revoked", [{ ...ready, listedModelIds: [stable] }], profileId, false],
    ["pending", [ready], profileId, false],
    ["failed refresh", [ready], profileId, false],
    ["other provider", [ready], profileId, true, [{ acquisition: "provider", provider: "other" }]],
    ["native", [ready], profileId, true, [{ acquisition: "native", provider: "xai" }]],
    ["xai failure", [ready], profileId, false, [{ acquisition: "provider", provider: "xai" }]],
  ] as const) {
    const cfg: OpenClawConfig = {
      auth: { order: { xai: [selected] } },
      agents: { defaults: { models: { "xai/*": {}, "xai/grok-5-beta": {} } } },
    };
    const snapshot = {
      entries,
      routeVariants: entries,
      providerOutcomes,
      pendingProviders: name === "pending" ? ["xai"] : [],
      refreshFailed: name === "failed refresh" || Boolean(refreshFailures),
      refreshFailures,
    };
    const projector = createModelCatalogDecisions({
      cfg,
      agentId: "main",
      snapshot,
      metadataSnapshot: metadata,
      preparedAuthStore,
      preferredProfileId: selected,
    });
    const context = createModelsListTestContext({
      cfg,
      catalog: entries,
      preparedAuthStore,
      metadataSnapshot: metadata,
    });
    for (const view of ["all", "configured"] as const) {
      const result = await buildModelsListResult({
        ...preloaded(cfg, snapshot, projector, false),
        source: { kind: "gateway", context },
        params: { view },
        agentId: "main",
      });
      const ids = result.models
        .filter((model) => model.provider === "xai")
        .map((model) => model.id);
      expect(ids, `${name}/${view}`).toContain(stable);
      expect(ids.includes(beta), `${name}/${view}`).toBe(visible);
      expect(result.models.find((row) => row.id === beta)?.listingValidUntil).toBe(
        visible ? ready.listingValidUntil : undefined,
      );
      expect(result.models.find((row) => row.id === stable)?.listingValidUntil).toBeUndefined();
    }
  }
});

it.each([false, true])("isolates ClawRouter cooldowns (managed=%s)", async (managed) => {
  const bundled = loadPluginManifest(path.resolve("extensions", "clawrouter"), false);
  assert(bundled.ok);
  expect(bundled.manifest.managesOwnAvailability).toBe(true);
  const scopedMetadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ ...bundled.manifest, managesOwnAvailability: managed }],
  });
  const limited = "anthropic/limited";
  const sibling = "openai/healthy";
  const catalog = [limited, sibling].map((id) => ({ id, name: id, provider: "clawrouter" }));
  const now = Date.now();
  const until = now + 15 * 60 * 60_000;
  const keyUntil = now + 60_000;
  for (const [cooldownReason, disabledUntil] of [
    ["rate_limit", keyUntil],
    ["rate_limit", now - 1],
    ["timeout", keyUntil],
    ["timeout", now - 1],
  ] as const) {
    const localCooldown = !managed || cooldownReason === "timeout";
    const context = createModelsListTestContext({
      catalog,
      metadataSnapshot: scopedMetadataSnapshot,
      preparedAuthStore: {
        version: 1,
        profiles: { shared: { provider: "clawrouter", type: "api_key", key: "fixture" } },
        usageStats: {
          shared: {
            cooldownReason,
            cooldownModel: limited,
            cooldownUntil: until,
            disabledReason: "billing",
            disabledUntil,
          },
        },
      },
    });
    const respond = await withPluginMetadataSnapshotScope(
      scopedMetadataSnapshot,
      () => requestModelsList(context, { view: "all" }),
      { trustConfigIdentity: true },
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        models: expect.arrayContaining([
          expect.objectContaining({
            id: limited,
            ...(!localCooldown && disabledUntil !== keyUntil
              ? { available: true }
              : {
                  available: false,
                  unavailableReason: "cooldown",
                  unavailableUntil: localCooldown ? until : keyUntil,
                }),
          }),
          expect.objectContaining({
            id: sibling,
            ...(disabledUntil === keyUntil
              ? { available: false, unavailableReason: "cooldown", unavailableUntil: keyUntil }
              : { available: true }),
          }),
        ]),
      }),
      undefined,
    );
    if (!localCooldown && disabledUntil !== keyUntil) {
      const serialized = JSON.stringify(respond.mock.calls[0]?.[1]);
      expect(serialized).not.toContain('"unavailableUntil"');
      expect(serialized).not.toContain('"unavailableReason"');
    }
  }
});

it("does not borrow recording support from the only case variant in a partial catalog", async () => {
  const provider = "fixture";
  const context = createModelsListTestContext({
    cfg: {
      gateway: { controlUi: { experimental: { audioRecordings: true } } },
      agents: { defaults: { model: "fixture/voice", modelPolicy: { allow: ["fixture/*"] } } },
    },
    catalog: [
      { provider, id: "voice", name: "Voice", api: "openai-responses", input: ["text", "audio"] },
    ],
    preparedAuthStore: modelAuthStore({ key: apiKey(provider) }),
  });
  const read = async (model: string) => {
    const response = await requestModelsList(context, {
      agentId: "main",
      view: "configured",
      recordingTarget: { provider, model },
    });
    return response.mock.calls[0]?.[1];
  };
  await expect(read("Voice")).resolves.toMatchObject({ recording: { supported: false } });
  await expect(read("voice")).resolves.toMatchObject({ recording: { supported: true } });
});

it.each([
  { api: "anthropic-messages", supported: false },
  { api: "google-generative-ai", supported: true },
  { api: "google-vertex", supported: true },
  { api: "google-interactions", supported: true },
  { api: "openai-completions", supported: true },
  { api: "azure-openai-responses", supported: true },
  { api: "openai-chatgpt-responses", supported: true },
] as const)(
  "requires both declared audio and a compatible API ($api)",
  async ({ api, supported }) => {
    const provider = "fixture";
    const context = createModelsListTestContext({
      cfg: {
        gateway: { controlUi: { experimental: { audioRecordings: true } } },
        agents: { defaults: { model: "fixture/sound", models: { "fixture/sound": {} } } },
      },
      catalog: [{ provider, id: "sound", name: "Sound", api, input: ["text", "audio"] }],
      catalogComplete: true,
      preparedAuthStore: modelAuthStore({ key: { type: "api_key", provider, key: "fixture" } }),
    });
    const response = await requestModelsList(context, {
      agentId: "main",
      view: "configured",
      includeDetails: true,
    });
    expect(response.mock.calls[0]?.[1]).toMatchObject({
      models: [{ available: true, input: ["text", "audio"] }],
      recording: { supported },
    });
  },
);

it.each([false, true])(
  "offers recording in an unplaced chat only when remote placement is optional (required: %s)",
  async (required) => {
    await withModelsListState(async () => {
      const provider = "fixture";
      const sessionKey = "agent:main:unplaced";
      const context = createModelsListTestContext({
        cfg: {
          gateway: { controlUi: { experimental: { audioRecordings: true } } },
          cloudWorkers: {
            requiredProfile: required ? "dedicated" : undefined,
            profiles: {
              dedicated: {
                provider: "device",
                settings: { device: "paired", inference: "gateway" },
              },
            },
          },
          agents: { defaults: { model: "fixture/sound" } },
        },
        catalog: [
          {
            provider,
            id: "sound",
            name: "Sound",
            api: "openai-responses",
            input: ["text", "audio"],
          },
        ],
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({ key: apiKey(provider) }),
      });
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: "unplaced", updatedAt: 1 },
      );
      const response = await requestModelsList(context, {
        agentId: "main",
        sessionKey,
        view: "configured",
      });
      expect(response.mock.calls[0]?.[1]).toMatchObject({
        models: [expect.objectContaining({ available: true, input: ["text", "audio"] })],
        recording: { supported: !required },
      });
    });
  },
);

it("previews the selected draft account rather than the default under a shared limit", async () => {
  await withModelsListState(
    async () => {
      const provider = "draft-audio";
      const api = "openai-responses" as const;
      const baseUrl = "https://draft-audio.invalid/v1";
      const models = [
        configuredModel("voice", "Voice", { input: ["text", "audio"] }),
        configuredModel("plain"),
      ];
      const owner = ensureProfileForEmail("draft-audio@example.test");
      const credential = apiKey(provider, "limited-draft-key");
      const { authProfileId } = connectUserModelAccount({
        ownerProfileId: owner.id,
        credential,
        assertCurrent() {},
      });
      const context = createModelsListTestContext({
        cfg: {
          gateway: { controlUi: { experimental: { audioRecordings: true } } },
          agents: {
            defaults: { model: { primary: "draft-audio/voice", fallbacks: ["draft-audio/plain"] } },
          },
          auth: { order: { [provider]: ["draft-audio:default"] } },
          models: { providers: { [provider]: { api, baseUrl, models } } },
        },
        catalog: models.map(({ id, name, input }) => ({ provider, id, name, input, api, baseUrl })),
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({ "draft-audio:default": apiKey(provider) }),
      });
      const client = {
        connect: gatewayConnect(["operator.admin"]),
        connId: "draft-audio",
        authenticatedUserProfile: gatewayProfile(owner.id),
      };
      context.getClientConnIds = () => new Set([client.connId]);
      const query = {
        agentId: "main",
        view: "configured",
        recordingTarget: { provider, model: "voice" },
      };
      const read = async (params: typeof query & { authProfileId?: string }) =>
        (await requestModelsList(context, params, client)).mock.calls[0]?.[1];
      await expect(read({ ...query, authProfileId })).resolves.toMatchObject({
        recording: { supported: true },
      });
      createProviderRateLimitRequest(
        { provider, id: "voice", baseUrl },
        { apiKey: credential.key },
      ).observe?.(
        buildEmbeddedRunnerAssistant({
          stopReason: "error",
          errorMessage: "429 Too Many Requests; Retry-After: 120 seconds",
        }),
      );
      await expect(read(query)).resolves.toMatchObject({ recording: { supported: false } });
      clearUserProfileAuthLink({ profileId: owner.id, provider });
      await expect(read(query)).resolves.toMatchObject({ recording: { supported: true } });
      await expect(read({ ...query, authProfileId })).resolves.toMatchObject({
        accountSelection: { kind: "personal", authProfileId },
        recording: { supported: false },
      });
    },
    { prepareProfileCatalog: true },
  );
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const)(
  "uses private recording metadata (named fallback: %s, advertised: %s)",
  async (named, advertised) => {
    const accountCatalog = createPreparedAccountCatalogAccess(() => true);
    const profileId = "openai:backup";
    const credential = oauth("backup");
    const route = {
      api: "openai-chatgpt-responses" as const,
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    const outcome = (accountId: string, audio: boolean) => ({
      provider: "openai",
      profileId: accountId,
      status: "ready" as const,
      listedModelIds: [openaiModel.id],
      modelAudioInput: { ...route, byModel: { [openaiModel.id]: audio } },
    });
    await accountCatalog.acquire({
      profileId,
      credential,
      allowDiscovery: true,
      load: async () => [outcome(profileId, advertised)],
    });
    const context = createModelsListTestContext({
      cfg: {
        gateway: { controlUi: { experimental: { audioRecordings: true } } },
        agents: {
          defaults: {
            model: named
              ? { primary: "text/plain", fallbacks: [`openai/${openaiModel.id}@${profileId}`] }
              : { primary: `openai/${openaiModel.id}` },
            models: {
              "text/plain": {},
              [`openai/${openaiModel.id}`]: { agentRuntime: { id: "openclaw" } },
            },
          },
        },
        auth: { order: { openai: [named ? "openai:default" : profileId] } },
      },
      catalog: [
        { provider: "text", id: "plain", name: "Plain", api: "openai-responses", input: ["text"] },
        { ...openaiModel, ...route, input: advertised ? ["text"] : ["text", "audio"] },
      ],
      catalogComplete: true,
      catalogDiagnostics: {
        accountCatalog,
        providerOutcomes: [outcome("openai:default", !advertised)],
      },
      preparedAuthStore: modelAuthStore(
        {
          "text:primary": apiKey("text"),
          "openai:default": oauth("default"),
          [profileId]: credential,
        },
        { "text:primary": { cooldownReason: "rate_limit", cooldownUntil: Date.now() + 300_000 } },
      ),
    });
    const response = await requestModelsList(context, { agentId: "main", view: "configured" });
    const result = response.mock.calls[0]?.[1];
    expect(result).toMatchObject({ recording: { supported: advertised } });
    if (!named) {
      const audioChoice = expect.objectContaining({
        id: openaiModel.id,
        input: expect.arrayContaining(["audio"]),
      });
      expect(result).toMatchObject({
        models: expect.arrayContaining([expect.objectContaining({ id: openaiModel.id })]),
      });
      expect(result).toMatchObject({
        models: advertised
          ? expect.arrayContaining([audioChoice])
          : expect.not.arrayContaining([audioChoice]),
      });
    }
  },
);

it.each(["default", "backup"] as const)(
  "checks the named recording fallback when the %s account is rejected",
  async (failed) => {
    const context = createModelsListTestContext({
      cfg: {
        gateway: { controlUi: { experimental: { audioRecordings: true } } },
        agents: {
          defaults: { model: { primary: "text/plain", fallbacks: ["sound/voice@sound:backup"] } },
        },
        auth: { order: { sound: ["sound:default"] } },
      },
      catalog: [
        { provider: "text", id: "plain", name: "Plain", api: "openai-responses", input: ["text"] },
        {
          provider: "sound",
          id: "voice",
          name: "Voice",
          api: "openai-responses",
          input: ["text", "audio"],
        },
      ],
      catalogComplete: true,
      catalogDiagnostics: {
        providerOutcomes: [
          { provider: "sound", status: "auth-rejected", profileId: `sound:${failed}` },
        ],
      },
      preparedAuthStore: modelAuthStore(
        {
          "text:primary": apiKey("text"),
          "sound:default": apiKey("sound", "default-key"),
          "sound:backup": apiKey("sound", "backup-key"),
        },
        { "text:primary": { cooldownReason: "rate_limit", cooldownUntil: Date.now() + 300_000 } },
      ),
    });
    const response = await requestModelsList(context, { agentId: "main", view: "configured" });
    expect(response.mock.calls[0]?.[1]).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({ id: "voice", available: failed !== "default" }),
      ]),
      recording: { supported: failed !== "backup" },
    });
  },
);

it("allows recording on a due audio probe without marking the cooling account available", async () => {
  const provider = "fixture";
  const context = createModelsListTestContext({
    cfg: {
      gateway: { controlUi: { experimental: { audioRecordings: true } } },
      agents: {
        defaults: {
          model: { primary: "fixture/voice", fallbacks: ["fixture/plain"] },
          models: { "fixture/voice": {}, "fixture/plain": {} },
        },
      },
    },
    catalog: ["voice", "plain"].map((id) => ({
      provider,
      id,
      name: id,
      api: "openai-responses",
      baseUrl: "https://fixture.invalid/v1",
      input: id === "voice" ? ["text", "audio"] : ["text"],
    })),
    catalogComplete: true,
    preparedAuthStore: {
      ...modelAuthStore({ key: { type: "api_key", provider, key: "fixture" } }),
      usageStats: {
        key: {
          cooldownReason: "rate_limit",
          cooldownUntil: Date.now() + 60_000,
          cooldownModel: "voice",
        },
      },
    },
  });
  const response = await requestModelsList(context, { agentId: "main", view: "configured" });
  expect(response.mock.calls[0]?.[1]).toMatchObject({
    models: expect.arrayContaining([
      expect.objectContaining({ id: "voice", available: false, unavailableReason: "cooldown" }),
    ]),
    recording: { supported: true },
  });
});

it.each([false, true])("projects cooldown only when unavailable (%s)", async (available) => {
  const cooldown = {
    unavailableReason: "cooldown" as const,
    unavailableUntil: 2_000_000_000_000,
  };
  const config = {
    agents: { defaults: { models: { "custom/test-model": {} } } },
  } as OpenClawConfig;
  const model = { id: "test-model", name: "Test Model", provider: "custom" };
  const snapshot = markPreparedModelCatalogFull({ entries: [model], routeVariants: [model] });
  const projector = decisions(snapshot, emptyAuthStore, config);
  const evaluateEntry = vi.spyOn(projector, "evaluateEntry").mockReturnValue({
    availability: available,
    ...cooldown,
    routeResolution: null,
  });
  const evaluateNative = vi.spyOn(projector, "evaluateNative");
  const prepared = await prepareModelsListResult(preloaded(config, snapshot, projector));

  const agentRuntime = expect.objectContaining({ id: "openclaw", source: "implicit" });
  expect(prepared.read().models).toEqual([
    { ...model, agentRuntime, tags: ["configured"], available, ...(available ? {} : cooldown) },
  ]);
  const hostEvaluations = evaluateEntry.mock.calls.length;
  evaluateNative.mockReturnValue({ availability: true, routeResolution: null });
  expect(prepared.read().models).toEqual([
    { ...model, agentRuntime, tags: ["configured"], available: true },
  ]);
  evaluateNative.mockReturnValue({ availability: false, routeResolution: null });
  expect(prepared.read().models).toEqual([
    { ...model, agentRuntime, tags: ["configured"], available: false },
  ]);
  expect(evaluateEntry).toHaveBeenCalledTimes(hostEvaluations);
});

it.each([
  {
    provider: "google",
    id: "gemini-2.5-flash",
    api: undefined,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    plan: false,
    recording: true,
  },
  {
    provider: "google",
    id: "gemini-2.5-flash",
    api: "google-interactions",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    plan: false,
    recording: true,
  },
  {
    provider: "google",
    id: "gemini-2.5-flash",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    plan: false,
    recording: true,
  },
  {
    provider: "google",
    id: "gemini-2.5-flash",
    api: "google-generative-ai",
    baseUrl: "https://proxy.example.com/v1beta",
    plan: false,
    recording: false,
  },
  {
    provider: "google-vertex",
    id: "gemini-2.5-flash",
    api: "google-vertex",
    baseUrl: "https://us-central1-aiplatform.googleapis.com",
    plan: false,
    recording: true,
  },
  {
    provider: "google-vertex",
    id: "gemini-2.5-flash",
    api: "google-vertex",
    baseUrl: "https://proxy.example.com/vertex",
    plan: false,
    recording: false,
  },
] as const)(
  "uses the selected native audio policy for $provider/$id with $api ($baseUrl)",
  async ({ provider, id, api, baseUrl, plan, recording }) => {
    const context = createModelsListTestContext({
      ...(provider === "google-vertex"
        ? {
            metadataSnapshot: createPluginMetadataSnapshotFixture({
              plugins: [
                {
                  id: "google",
                  origin: "bundled",
                  providers: ["google", "google-gemini-cli", "google-vertex"],
                },
              ],
            }),
          }
        : {}),
      cfg: { models: { providers: { [provider]: { api, baseUrl, models: [] } } } },
      catalog: [
        {
          provider,
          id,
          name: id,
          api: api ?? "google-generative-ai",
          baseUrl,
          input: ["text", "image", "video"],
        },
      ],
      catalogComplete: true,
      preparedAuthStore: modelAuthStore({
        [`${provider}:key`]: { type: "api_key", provider, key: "fixture" },
        ...(plan ? { [`${provider}:plan`]: { ...oauth(provider), provider } } : {}),
      }),
    });
    const response = await requestModelsList(context, { agentId: "main", provider });
    const result = response.mock.calls[0]?.[1];
    expect(result).toMatchObject({ models: [{ provider, id, available: true }] });
    const acceptsAudio = { models: [{ input: expect.arrayContaining(["audio"]) }] };
    if (recording) {
      expect(result).toMatchObject(acceptsAudio);
    } else {
      expect(result).not.toMatchObject(acceptsAudio);
    }
  },
);

it("uses Platform defaults but requires an advertised grant on ChatGPT subscriptions", async () => {
  const provider = "openai";
  const id = "gpt-6.3-astra";
  const platformContext = createModelsListTestContext({
    cfg: {
      agents: {
        defaults: {
          models: { [`${provider}/${id}`]: { agentRuntime: { id: "openclaw" } } },
        },
      },
      models: {
        providers: {
          openai: { api: "openai-responses", baseUrl: "https://api.openai.com/v1", models: [] },
        },
      },
    },
    catalog: [
      {
        provider,
        id,
        name: "GPT-6.3 Astra",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        input: ["text", "image"],
      },
    ],
    catalogComplete: true,
    preparedAuthStore: modelAuthStore({
      "openai:key": { type: "api_key", provider, key: "fixture" },
    }),
  });
  const platformResponse = await requestModelsList(platformContext, { agentId: "main", provider });
  expect(platformResponse.mock.calls[0]?.[1]).toMatchObject({
    models: [
      {
        provider,
        id,
        available: true,
        agentRuntime: { id: "openclaw" },
        input: expect.arrayContaining(["audio"]),
      },
    ],
  });

  for (const advertised of [false, true]) {
    const subscriptionContext = createModelsListTestContext({
      cfg: {
        gateway: { controlUi: { experimental: { audioRecordings: true } } },
        agents: {
          defaults: {
            models: { [`${provider}/${id}`]: { agentRuntime: { id: "openclaw" } } },
          },
        },
      },
      catalog: [
        {
          provider,
          id,
          name: "GPT-6.3 Astra",
          api: "openai-chatgpt-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          input: advertised ? ["text", "image", "audio"] : ["text", "image"],
        },
      ],
      catalogComplete: true,
      preparedAuthStore: modelAuthStore({
        "openai:sub": { ...oauth(provider), provider },
      }),
    });
    const subscriptionResponse = await requestModelsList(subscriptionContext, {
      agentId: "main",
      recordingTarget: { provider, model: id, agentRuntime: "openclaw" },
      view: "configured",
      includeDetails: true,
    });
    const subscriptionResult = subscriptionResponse.mock.calls[0]?.[1];
    expect(subscriptionResult).toMatchObject({
      models: [
        {
          provider,
          id,
          available: true,
          agentRuntime: { id: "openclaw" },
        },
      ],
    });
    expect(subscriptionResult).toMatchObject({ recording: { supported: advertised } });
    if (advertised) {
      expect(subscriptionResult).toMatchObject({
        models: [{ input: expect.arrayContaining(["audio"]) }],
      });
    } else {
      expect(subscriptionResult).not.toMatchObject({
        models: [{ input: expect.arrayContaining(["audio"]) }],
      });
    }
  }
  const deniedContext = createModelsListTestContext({
    cfg: {
      agents: {
        defaults: {
          models: { [`${provider}/${id}`]: { agentRuntime: { id: "openclaw" } } },
        },
      },
      models: {
        providers: {
          openai: { api: "openai-responses", baseUrl: "https://api.openai.com/v1", models: [] },
        },
      },
    },
    catalog: [
      {
        provider,
        id,
        name: "GPT-6.3 Astra",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        input: ["text", "image"],
        inference: { chat: true, audioInput: false },
      },
    ],
    catalogComplete: true,
    preparedAuthStore: modelAuthStore({
      "openai:key": { type: "api_key", provider, key: "fixture" },
    }),
  });
  const deniedResponse = await requestModelsList(deniedContext, { agentId: "main", provider });
  const deniedResult = deniedResponse.mock.calls[0]?.[1];
  expect(deniedResult).toMatchObject({
    models: [{ provider, id, available: true, agentRuntime: { id: "openclaw" } }],
  });
  expect(deniedResult).not.toMatchObject({
    models: [{ input: expect.arrayContaining(["audio"]) }],
  });
  const { resolveAttemptProviderInput } = await import("../../agents/model-input.js");
  expect(
    resolveAttemptProviderInput(
      {
        id,
        provider,
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        input: ["text", "image"],
      },
      undefined,
      {
        entries: [
          {
            provider,
            id,
            name: "GPT-6.3 Astra",
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            input: ["text", "image"],
            inference: { chat: true, audioInput: false },
          },
        ],
        routeVariants: [
          {
            provider,
            id,
            name: "GPT-6.3 Astra",
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            input: ["text", "image"],
            inference: { chat: true, audioInput: false },
          },
        ],
      },
    ),
  ).toBeUndefined();
});

it("publishes discovered audio inputs in models.list without widening runtime inputs", async () => {
  const provider = "clawrouter";
  const id = "openai/fixture";
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: provider,
        providers: [provider],
        modelCatalog: { discovery: { clawrouter: "runtime" } },
      },
    ],
  });
  const registry = ModelRegistry.fromCapturedSources(
    AuthStorage.inMemory(),
    "/unused/models.json",
    {
      modelsJsonContents: null,
      pluginMetadataSnapshot: metadata,
      pluginCatalogs: [
        {
          pluginId: provider,
          contents: JSON.stringify({
            generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
            providers: {
              clawrouter: {
                api: "openai-responses",
                baseUrl: "https://router.example/v1",
                models: [{ id, input: ["text", "image", "audio"] }],
              },
            },
          }),
        },
      ],
    },
  );
  expect(registry.find(provider, id)?.input).toEqual(["text", "image"]);
  const snapshot = await buildPreparedModelCatalogSnapshot({
    config: {},
    agentDir: "/unused",
    authCredentials: {},
    models: registry.getAll(),
    metadataSnapshot: metadata,
    includeProviderPluginAugmentation: false,
    providerOutcomes: [{ provider, status: "ready" }],
  });
  const context = createModelsListTestContext({
    metadataSnapshot: metadata,
    catalog: snapshot.entries,
    catalogComplete: true,
    preparedAuthStore: modelAuthStore({
      "clawrouter:default": { type: "api_key", provider, key: "fixture" },
    }),
    catalogDiagnostics: { providerOutcomes: [{ provider, status: "ready" }] },
  });
  const picker = await requestModelsList(context, { agentId: "main", provider });
  expect(picker.mock.calls[0]?.[1]).toMatchObject({
    models: [{ provider, id, input: ["text", "image", "audio"] }],
  });
  const respond = await requestModelsList(context, {
    agentId: "main",
    provider,
    includeDetails: true,
    refresh: true,
  });
  expect(respond.mock.calls[0]?.[1]).toMatchObject({
    models: [{ provider, id, input: ["text", "image", "audio"] }],
  });
});

it("preserves same-route live audio additions and denials over manifest catalog metadata", async () => {
  const provider = "clawrouter";
  const addedId = "openai/live-audio-added";
  const deniedId = "openai/live-audio-denied";
  const baseUrl = "https://router.example/v1";
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: provider,
        providers: [provider],
        modelCatalog: {
          discovery: { clawrouter: "runtime" },
          providers: {
            clawrouter: {
              api: "openai-responses",
              baseUrl,
              models: [
                {
                  id: addedId,
                  name: "Live Audio Added",
                  reasoning: false,
                  input: ["text", "image"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 8192,
                },
                {
                  id: deniedId,
                  name: "Live Audio Denied",
                  reasoning: false,
                  input: ["text", "image"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        },
      },
    ],
  });
  const registry = ModelRegistry.fromCapturedSources(
    AuthStorage.inMemory(),
    "/unused/models.json",
    {
      modelsJsonContents: null,
      pluginMetadataSnapshot: metadata,
      pluginCatalogs: [
        {
          pluginId: provider,
          contents: JSON.stringify({
            generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
            providers: {
              clawrouter: {
                api: "openai-responses",
                baseUrl,
                models: [
                  { id: addedId, input: ["text", "image", "audio"] },
                  {
                    id: deniedId,
                    input: ["text", "image"],
                    inference: { chat: true, audioInput: false },
                  },
                ],
              },
            },
          }),
        },
      ],
    },
  );
  const snapshot = await buildPreparedModelCatalogSnapshot({
    config: {},
    agentDir: "/unused",
    authCredentials: {},
    models: registry.getAll(),
    metadataSnapshot: metadata,
    includeProviderPluginAugmentation: false,
    providerOutcomes: [{ provider, status: "ready" }],
  });
  const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  expect(byId.get(addedId)?.input).toEqual(["text", "image", "audio"]);
  expect(byId.get(deniedId)?.input).toEqual(["text", "image"]);
  expect(byId.get(deniedId)?.inference).toMatchObject({ chat: true, audioInput: false });

  const differentRouteBase = "https://router.example/inference/google/v1beta";
  const crossRouteRegistry = ModelRegistry.fromCapturedSources(
    AuthStorage.inMemory(),
    "/unused/models.json",
    {
      modelsJsonContents: null,
      pluginMetadataSnapshot: metadata,
      pluginCatalogs: [
        {
          pluginId: provider,
          contents: JSON.stringify({
            generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
            providers: {
              clawrouter: {
                api: "google-generative-ai",
                baseUrl: differentRouteBase,
                models: [
                  { id: addedId, input: ["text", "image", "audio"] },
                  {
                    id: deniedId,
                    input: ["text", "image"],
                    inference: { chat: true, audioInput: false },
                  },
                ],
              },
            },
          }),
        },
      ],
    },
  );
  const crossRouteSnapshot = await buildPreparedModelCatalogSnapshot({
    config: {},
    agentDir: "/unused",
    authCredentials: {},
    models: crossRouteRegistry.getAll(),
    metadataSnapshot: metadata,
    includeProviderPluginAugmentation: false,
    providerOutcomes: [{ provider, status: "ready" }],
  });
  const crossVariants = crossRouteSnapshot.routeVariants.filter(
    (entry) => entry.baseUrl === differentRouteBase,
  );
  const crossById = new Map(crossVariants.map((entry) => [entry.id, entry]));
  expect(crossById.get(addedId)?.input).toEqual(["text", "image", "audio"]);
  expect(crossById.get(deniedId)?.input).toEqual(["text", "image"]);
  expect(crossById.get(deniedId)?.inference).toMatchObject({ chat: true, audioInput: false });

  const { resolveAttemptProviderInput } = await import("../../agents/model-input.js");
  expect(
    resolveAttemptProviderInput(
      {
        provider,
        id: deniedId,
        api: "google-generative-ai",
        baseUrl: differentRouteBase,
        input: ["text", "image"],
      },
      {
        models: {
          providers: {
            clawrouter: {
              api: "google-generative-ai",
              baseUrl: differentRouteBase,
              models: [
                {
                  id: deniedId,
                  name: "Live Audio Denied",
                  reasoning: false,
                  input: ["text", "audio"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        },
      },
      crossRouteSnapshot,
    ),
  ).toBeUndefined();
});

it("resolves attempt audio denial from the matching physical route variant even with configured text/image inputs", async () => {
  const { resolveAttemptProviderInput } = await import("../../agents/model-input.js");
  const provider = "openai";
  const id = "gpt-6.3-astra";
  const cfg = {
    models: {
      providers: {
        openai: {
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: [
            {
              id,
              name: "GPT-6.3 Astra",
              reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
  } as OpenClawConfig;
  const otherVariant = {
    provider,
    id,
    name: "GPT-6.3 Astra",
    api: "openai-completions" as const,
    baseUrl: "https://other.example/v1",
    input: ["text", "image", "audio"] as ("text" | "image" | "audio")[],
  };
  const deniedVariant = {
    provider,
    id,
    name: "GPT-6.3 Astra",
    api: "openai-responses" as const,
    baseUrl: "https://api.openai.com/v1",
    input: ["text", "image"] as ("text" | "image")[],
    inference: { chat: true, audioInput: false },
  };
  expect(
    resolveAttemptProviderInput(
      {
        provider,
        id,
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        input: ["text", "image"],
      },
      cfg,
      {
        entries: [otherVariant],
        routeVariants: [otherVariant, deniedVariant],
      },
    ),
  ).toBeUndefined();

  const audioConfiguredCfg = {
    models: {
      providers: {
        openai: {
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: [
            {
              id,
              name: "GPT-6.3 Astra",
              reasoning: true,
              input: ["text", "image", "audio"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
  } as OpenClawConfig;
  expect(
    resolveAttemptProviderInput(
      {
        provider,
        id,
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        input: ["text", "image"],
      },
      audioConfiguredCfg,
      {
        entries: [otherVariant],
        routeVariants: [otherVariant, deniedVariant],
      },
    ),
  ).toBeUndefined();

  const { buildOpenAICompatibleLiveModels } =
    await import("../../plugin-sdk/provider-catalog-live-normalize.internal.js");
  const [exactSeedDenied] = buildOpenAICompatibleLiveModels(
    [{ id: "vendor/denied-audio", input_modalities: ["text"] }],
    {
      api: "openai-completions",
      baseUrl: "https://llm.chutes.ai/v1",
      models: [
        {
          id: "vendor/denied-audio",
          name: "Denied Audio",
          reasoning: false,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8192,
        },
      ],
    },
  );
  assert(exactSeedDenied);
  const chutesAdmitted = {
    ...exactSeedDenied,
    provider: "chutes",
    api: "openai-completions" as const,
    baseUrl: "https://llm.chutes.ai/v1",
  };
  const staleChutesAudioCfg = {
    models: {
      providers: {
        chutes: {
          api: "openai-completions",
          baseUrl: "https://llm.chutes.ai/v1",
          models: [
            {
              id: "vendor/denied-audio",
              name: "Denied Audio",
              reasoning: false,
              input: ["text", "audio"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
  } as OpenClawConfig;
  expect(
    resolveAttemptProviderInput(
      {
        provider: "chutes",
        id: "vendor/denied-audio",
        api: "openai-completions",
        baseUrl: "https://llm.chutes.ai/v1",
        input: ["text", "image"],
      },
      staleChutesAudioCfg,
      {
        entries: [chutesAdmitted],
        routeVariants: [chutesAdmitted],
      },
    ),
  ).toBeUndefined();

  const [reGrantedFromDenied] = buildOpenAICompatibleLiveModels(
    [{ id: "vendor/denied-audio", input_modalities: ["text", "audio"] }],
    {
      api: "openai-completions",
      baseUrl: "https://llm.chutes.ai/v1",
      models: [exactSeedDenied],
    },
  );
  assert(reGrantedFromDenied);
  const reGrantedAdmitted = {
    ...reGrantedFromDenied,
    provider: "chutes",
    api: "openai-completions" as const,
    baseUrl: "https://llm.chutes.ai/v1",
  };
  expect(
    resolveAttemptProviderInput(
      {
        provider: "chutes",
        id: "vendor/denied-audio",
        api: "openai-completions",
        baseUrl: "https://llm.chutes.ai/v1",
        input: ["text"],
      },
      undefined,
      {
        entries: [reGrantedAdmitted],
        routeVariants: [reGrantedAdmitted],
      },
    ),
  ).toEqual(["text", "audio"]);
});

it("distinguishes defaulted text input from explicit text-only choices across picker overrides and attempt input", async () => {
  const { applyModelDefaults } = await import("../../config/defaults.js");
  const { configuredModelCatalogEntry } = await import("../../agents/model-catalog-entry.js");
  const { createConfiguredModelCatalogOverridesResolver } =
    await import("../../agents/model-catalog-route.js");
  const { resolveAttemptProviderInput } = await import("../../agents/model-input.js");

  const baseUrl = "https://bifrost.example.com/v1";
  const rawCfg = {
    models: {
      providers: {
        bifrost: {
          api: "openai-completions",
          baseUrl,
          models: [
            { id: "sparse-audio", name: "Sparse Audio" },
            { id: "explicit-text", name: "Explicit Text", input: ["text"] },
            { id: "stale-audio", name: "Stale Audio", input: ["text", "audio"] },
          ],
        },
      },
    },
  } as unknown as OpenClawConfig;
  const { captureDefaultedModelInputs, restoreDefaultedModelInputs } =
    await import("../../config/model-provider-rows.js");
  const runtimeCfg = applyModelDefaults(rawCfg);
  const { materializedCfg, defaults } = structuredClone({
    materializedCfg: runtimeCfg,
    defaults: captureDefaultedModelInputs(runtimeCfg.models?.providers),
  });
  restoreDefaultedModelInputs(materializedCfg.models?.providers, defaults);
  const bifrostProvider = materializedCfg.models!.providers!.bifrost!;
  const sparseModel = bifrostProvider.models.find((model) => model.id === "sparse-audio")!;
  const explicitTextModel = bifrostProvider.models.find((model) => model.id === "explicit-text")!;
  const acceptedAudio = {
    provider: "bifrost",
    id: "sparse-audio",
    name: "Sparse Audio",
    api: "openai-completions" as const,
    baseUrl,
    input: ["text", "audio"] as Array<"text" | "image" | "audio">,
  };
  expect(
    configuredModelCatalogEntry({
      provider: "bifrost",
      id: "sparse-audio",
      model: sparseModel,
      providerConfig: bifrostProvider,
      accepted: acceptedAudio,
    }).input,
  ).toEqual(["text", "audio"]);
  expect(
    configuredModelCatalogEntry({
      provider: "bifrost",
      id: "explicit-text",
      model: explicitTextModel,
      providerConfig: bifrostProvider,
      accepted: { ...acceptedAudio, id: "explicit-text", name: "Explicit Text" },
    }).input,
  ).toEqual(["text"]);

  const resolveOverrides = createConfiguredModelCatalogOverridesResolver({ cfg: materializedCfg });
  expect(resolveOverrides({ provider: "bifrost", id: "sparse-audio" })?.input).toBeUndefined();
  expect(resolveOverrides({ provider: "bifrost", id: "explicit-text" })?.input).toEqual(["text"]);
  expect(resolveOverrides({ provider: "bifrost", id: "stale-audio" })?.input).toEqual([
    "text",
    "audio",
  ]);

  const admittedEntries = [
    {
      provider: "bifrost",
      id: "sparse-audio",
      name: "Sparse Audio",
      api: "openai-completions" as const,
      baseUrl,
      input: ["text", "audio"] as Array<"text" | "image" | "audio">,
    },
    {
      provider: "bifrost",
      id: "explicit-text",
      name: "Explicit Text",
      api: "openai-completions" as const,
      baseUrl,
      input: ["text", "audio"] as Array<"text" | "image" | "audio">,
    },
    {
      provider: "bifrost",
      id: "stale-audio",
      name: "Stale Audio",
      api: "openai-completions" as const,
      baseUrl,
      input: ["text"] as Array<"text" | "image" | "audio">,
      inference: { chat: true, audioInput: false },
    },
  ];
  const admitted = { entries: admittedEntries, routeVariants: admittedEntries };

  expect(
    resolveAttemptProviderInput(
      {
        provider: "bifrost",
        id: "sparse-audio",
        api: "openai-completions",
        baseUrl,
        input: ["text"],
      },
      materializedCfg,
      admitted,
    ),
  ).toEqual(["text", "audio"]);
  expect(
    resolveAttemptProviderInput(
      {
        provider: "bifrost",
        id: "explicit-text",
        api: "openai-completions",
        baseUrl,
        input: ["text"],
      },
      materializedCfg,
      admitted,
    ),
  ).toBeUndefined();
  expect(
    resolveAttemptProviderInput(
      {
        provider: "bifrost",
        id: "stale-audio",
        api: "openai-completions",
        baseUrl,
        input: ["text"],
      },
      materializedCfg,
      admitted,
    ),
  ).toBeUndefined();

  const { configuredModelSupportsNativeVideo, supportsRecordingInput } =
    await import("../../agents/model-input.js");
  const { loadBundledPluginManifestRegistry } =
    await import("../../plugins/manifest-registry-build.js");
  const googleCfg = applyModelDefaults(
    {
      models: {
        providers: {
          google: {
            api: "google-generative-ai",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            models: [
              { id: "gemini-2.5-flash", name: "Gemini Text Only", input: ["text"] },
              { id: "gemini-2.5-pro", name: "Gemini Omitted Input" },
            ],
          },
          nvidia: {
            api: "openai-completions",
            baseUrl: "https://integrate.api.nvidia.com/v1",
            models: [{ id: "nvidia/nemotron-3.5-super-vl-120b-a12b", name: "Nemotron VL" }],
          },
        },
      },
    } as unknown as OpenClawConfig,
    { manifestRegistry: loadBundledPluginManifestRegistry() },
  );

  const googleFlashRoute = {
    provider: "google",
    id: "gemini-2.5-flash",
    api: "google-generative-ai" as const,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    input: ["text"] as Array<"text" | "image">,
  };
  expect(supportsRecordingInput(googleFlashRoute, googleFlashRoute, { cfg: googleCfg })).toBe(
    false,
  );
  expect(resolveAttemptProviderInput(googleFlashRoute, googleCfg)).toBeUndefined();

  const platform = {
    provider: "openai",
    id: "gpt-6.3-astra",
    api: "openai-responses" as const,
    baseUrl: "https://api.openai.com/v1",
    input: ["text" as const],
  };
  const rootConfig = {
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com",
          api: platform.api,
          models: [configuredModel(platform.id, "Voice", { input: ["text"] })],
        },
      },
    },
  };
  expect(supportsRecordingInput(platform, platform, { cfg: rootConfig })).toBe(false);
  expect(resolveAttemptProviderInput(platform, rootConfig)).toBeUndefined();
  const googleProRoute = {
    provider: "google",
    id: "gemini-2.5-pro",
    api: "google-generative-ai" as const,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    input: ["text"] as Array<"text" | "image">,
  };
  const restricted = {
    models: {
      providers: {
        google: {
          api: googleProRoute.api,
          baseUrl: "https://generativelanguage.googleapis.com",
          models: [
            {
              ...googleCfg.models!.providers!.google!.models[0]!,
              id: googleProRoute.id,
              input: ["text" as const],
            },
          ],
        },
      },
    },
  };
  expect(supportsRecordingInput(googleProRoute, googleProRoute, { cfg: restricted })).toBe(false);
  expect(resolveAttemptProviderInput(googleProRoute, restricted)).toBeUndefined();
  expect(supportsRecordingInput(googleProRoute, googleProRoute, { cfg: googleCfg })).toBe(true);
  expect(resolveAttemptProviderInput(googleProRoute, googleCfg)).toEqual(["text", "audio"]);

  expect(
    configuredModelSupportsNativeVideo({
      cfg: googleCfg,
      provider: "nvidia",
      modelId: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      api: "openai-completions",
    }),
  ).toBe(true);
  expect(
    resolveAttemptProviderInput(
      {
        provider: "nvidia",
        id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        api: "openai-completions",
        baseUrl: "https://integrate.api.nvidia.com/v1",
        input: ["text", "image"],
      },
      googleCfg,
    ),
  ).toEqual(["text", "image", "video"]);
});
