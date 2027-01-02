import chalk from "chalk";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as terminalTable from "../../../packages/terminal-core/src/table.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  createApiKeyCredential,
  createOAuthRefreshCredential,
} from "../../agents/auth-profiles/credential-fixtures.test-support.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "../../agents/auth-profiles/oauth-refresh-marker.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { model as createModel, row } from "../../agents/model-catalog-fixtures.test-support.js";
import * as openAIModelRoutes from "../../agents/openai-model-routes.js";
import type { AgentModelConfig } from "../../config/types.agents-shared.js";
import type { ModelDefinitionConfig, OpenClawConfig } from "../../config/types.js";
import * as gateway from "../../gateway/call.js";
import * as gatewayLock from "../../infra/gateway-lock.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { setCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata.test-support.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createTestRuntime } from "../test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => {
  const store: AuthProfileStore = { version: 1, profiles: {} };
  const envCandidateMap = {
    anthropic: ["ANTHROPIC_API_KEY"],
    google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    openai: ["OPENAI_OAUTH_TOKEN", "OPENAI_API_KEY"],
  };
  return {
    store,
    resolveAgentDir: vi.fn().mockReturnValue("/tmp/openclaw-agent"),
    resolveAgentWorkspaceDir: vi.fn().mockReturnValue("/tmp/openclaw-agent/workspace"),
    ensureAuthProfileStore: vi.fn().mockReturnValue(store),
    getRuntimeAuthProfileStoreSnapshot: vi.fn(),
    loadPersistedAuthProfileStore: vi.fn().mockReturnValue(store),
    resolveAuthStorePathForDisplayAsync: vi.fn(
      async (agentDir?: string) => `${agentDir ?? "/tmp/openclaw-agent"}/auth-profiles.json`,
    ),
    resolveEnvApiKey: vi.fn((_provider: string): { apiKey: string; source: string } | null => null),
    resolveProviderEnvAuthLookupMaps: vi.fn().mockReturnValue({
      aliasMap: { "codex-cli": "openai" },
      envCandidateMap,
      authEvidenceMap: {},
    }),
    listProviderEnvAuthLookupKeys: vi.fn(() => ["anthropic", "google", "openai", "openai"]),
    listKnownProviderEnvApiKeyNames: vi.fn(() => Object.values(envCandidateMap).flat().toSorted()),
    createConfigIO: vi.fn(() => ({ configPath: "/tmp/openclaw-dev/openclaw.json" })),
    loadConfig: vi.fn(),
    loadProviderUsageSummary: vi.fn().mockResolvedValue(undefined),
    runAuthProbes: vi
      .fn<typeof import("./list.probe.js").runAuthProbes>()
      .mockImplementation(async ({ options }) => ({
        startedAt: 0,
        finishedAt: 0,
        durationMs: 0,
        totalTargets: 0,
        options,
        results: [],
      })),
    resolveRuntimeSyntheticAuthProviderRefs: vi.fn().mockReturnValue([]),
    resolveProviderSyntheticAuthWithPlugin: vi.fn(),
    resolveAgentHarnessOwnerPluginIds: vi.fn().mockReturnValue(["codex"]),
    runPluginPayloadSmokeCheckForManifestRecords: vi
      .fn()
      .mockResolvedValue({ checked: ["codex"], failures: [] }),
    resolveAgentHarnessRuntimeAvailability: vi.fn().mockReturnValue({
      status: "available",
      ownerPluginIds: ["codex"],
    }),
    loadModelCatalog: vi.fn().mockResolvedValue([]),
    modelCatalogRouteVariants: undefined as unknown[] | undefined,
  };
});

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentDir: mocks.resolveAgentDir,
  resolveAgentWorkspaceDir: mocks.resolveAgentWorkspaceDir,
}));
vi.mock("../../agents/workspace.js", () => ({
  resolveDefaultAgentWorkspaceDir: vi.fn().mockReturnValue("/tmp/openclaw-agent/workspace"),
}));
vi.mock("../../agents/auth-profiles/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/paths.js")>()),
  resolveAuthStorePathForDisplayAsync: mocks.resolveAuthStorePathForDisplayAsync,
}));
vi.mock("../../agents/auth-profiles/persisted.js", () => ({
  loadPersistedAuthProfileStore: mocks.loadPersistedAuthProfileStore,
}));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  getRuntimeAuthProfileStoreSnapshot: mocks.getRuntimeAuthProfileStoreSnapshot,
}));
vi.mock("../../agents/auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store-runtime.js")>()),
  ensureAuthProfileStoreAsync: async (...args: unknown[]) => mocks.ensureAuthProfileStore(...args),
  ensureAuthProfileStoreWithoutExternalProfilesAsync: async (...args: unknown[]) =>
    mocks.ensureAuthProfileStore(...args),
}));
vi.mock("../../agents/model-auth-env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-auth-env.js")>()),
  resolveEnvApiKey: mocks.resolveEnvApiKey,
}));
vi.mock("../../agents/model-auth-env-vars.js", () => ({
  listProviderEnvAuthLookupKeys: mocks.listProviderEnvAuthLookupKeys,
  resolveProviderEnvAuthLookupMaps: mocks.resolveProviderEnvAuthLookupMaps,
  listKnownProviderEnvApiKeyNames: mocks.listKnownProviderEnvApiKeyNames,
}));
vi.mock("../../agents/model-selection-cli.js", () => ({
  isCliProvider: vi.fn((provider: string) => provider === "claude-cli"),
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  createConfigIO: mocks.createConfigIO,
}));
vi.mock("./list.probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./list.probe.js")>()),
  runAuthProbes: mocks.runAuthProbes,
}));
vi.mock("./load-config.js", () => ({
  loadModelsConfig: async () => mocks.loadConfig(),
}));
vi.mock("../../infra/provider-usage.js", () => ({
  formatUsageWindowSummary: vi.fn().mockReturnValue("-"),
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
  resolveUsageProviderId: vi.fn((providerId: string) => providerId),
}));
vi.mock("../../plugins/synthetic-auth.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/synthetic-auth.runtime.js")>()),
  resolveRuntimeSyntheticAuthProviderRefs: mocks.resolveRuntimeSyntheticAuthProviderRefs,
}));
vi.mock("../../plugins/provider-runtime.js", () => ({
  prepareProviderSyntheticAuthWithPlugin: mocks.resolveProviderSyntheticAuthWithPlugin,
}));
vi.mock("../../agents/harness/runtime-plugin.js", () => ({
  resolveAgentHarnessOwnerPluginIds: mocks.resolveAgentHarnessOwnerPluginIds,
  resolveAgentHarnessRuntimeAvailability: mocks.resolveAgentHarnessRuntimeAvailability,
}));
vi.mock("../../plugins/payload-verification.js", () => ({
  runPluginPayloadSmokeCheckForManifestRecords: mocks.runPluginPayloadSmokeCheckForManifestRecords,
}));
vi.mock("../../agents/prepared-model-catalog.js", () => ({
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
  loadPreparedModelCatalogSnapshot: async (...args: unknown[]) => {
    const entries = await mocks.loadModelCatalog(...args);
    return { entries, routeVariants: mocks.modelCatalogRouteVariants ?? entries };
  },
}));

import { modelsStatusCommand } from "./list.status-command.js";

mocks.loadConfig.mockReturnValue(
  statusConfig("anthropic/claude-opus-4-6", [], true, {
    models: { "anthropic/claude-opus-4-6": { alias: "Opus" } },
  }),
);
const defaultStore: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:default": createOAuthRefreshCredential({
      provider: "anthropic",
      email: "peter@example.com",
    }),
    "anthropic:work": createApiKeyCredential("anthropic", "test-key"),
    "openai:default": createOAuthRefreshCredential(),
    "openai:api-key": createApiKeyCredential("openai", "abc123"),
  },
};
Object.assign(mocks.store, structuredClone(defaultStore));
const restoreMocks = Object.values(mocks).flatMap((mock) => {
  if (!vi.isMockFunction(mock)) {
    return [];
  }
  const implementation = mock.getMockImplementation();
  return [
    () => {
      mock.mockReset();
      if (implementation) {
        mock.mockImplementation(implementation);
      }
    },
  ];
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const restore of restoreMocks) {
    restore();
  }
  for (const key of Object.keys(mocks.store)) {
    Reflect.deleteProperty(mocks.store, key);
  }
  Object.assign(mocks.store, structuredClone(defaultStore));
  mocks.modelCatalogRouteVariants = undefined;
});

type StatusOptions = Parameters<typeof modelsStatusCommand>[0];
async function jsonStatus(options: StatusOptions = {}) {
  const runtime = createTestRuntime();
  await modelsStatusCommand({ json: true, ...options }, runtime);
  return { runtime, payload: JSON.parse(String(runtime.log.mock.calls[0]?.[0])) };
}
async function textStatus(options: StatusOptions = {}) {
  const runtime = createTestRuntime();
  await modelsStatusCommand(options, runtime);
  return { runtime, text: runtime.log.mock.calls.flat().join("\n") };
}
async function failingStatus() {
  const json = await jsonStatus({ check: true });
  const text = await textStatus({ check: true });
  for (const { runtime } of [json, text]) {
    expect(runtime.exit).toHaveBeenCalledWith(1);
  }
  return { payload: json.payload, text: text.text };
}
function expectText(text: string, ...parts: string[]) {
  for (const part of parts) {
    expect(text).toContain(part);
  }
}

it.each([false, true])("keeps exact configured aliases (reverse=%s)", async (reverse) => {
  const flat = "custom/model";
  const nested = "custom/custom/model";
  const ids = reverse ? ["custom/model", "model"] : ["model", "custom/model"];
  const models = Object.fromEntries(
    ids.map((id) => [`custom/${id}`, { alias: id === "model" ? "flat" : "nested" }]),
  );
  const cfg: OpenClawConfig = {
    ...statusConfig(nested, [flat], false, {
      models,
      utilityModel: "nested",
      modelPolicy: { allow: [flat, nested] },
    }),
    models: {
      providers: {
        custom: {
          api: "openai-completions",
          baseUrl: "https://custom.example/v1",
          models: ids.map((id) => createModel(id)),
        },
      },
    },
  };
  mocks.loadConfig.mockReturnValue(cfg);
  const { payload } = await jsonStatus();
  expect.soft(payload.resolvedDefault).toBe(nested);
  expect.soft(payload.aliases).toEqual({ flat, nested });
  expect.soft(payload.allowed).toEqual([nested, flat]);
  expect.soft(payload.utilityModel.ref).toBe(nested);
});

it("keeps configured model controls out of text status while preserving JSON", async () => {
  const primary = "anthropic/claude-sonnet-4-6";
  const alias = "café\u001b[2J\nforged";
  const fallback = "anthropic/fallback\u001b[2J\nforged";
  mocks.loadConfig.mockReturnValue(
    statusConfig(primary, [fallback], false, {
      models: { [primary]: { alias }, [fallback]: {} },
      imageModel: { primary: "openai/image", fallbacks: [fallback] },
      utilityModel: "",
    }),
  );
  const { text } = await textStatus();
  expectText(text, "café\\nforged", "anthropic/fallback\\nforged");
  expect(text).not.toContain("\u001b[2J");
  expect(text).not.toContain("\nforged");
  const { payload } = await jsonStatus();
  expect(payload.aliases[alias]).toBe(primary);
  expect(payload.fallbacks).toEqual([fallback]);
});

function codexRoute(
  status: string,
  effective = { kind: "profiles", detail: "/tmp/openclaw-agent/auth-profiles.json" },
) {
  return { provider: "openai", runtime: "codex", authProvider: "openai", status, effective };
}

function configureAgents(
  defaults: AgentDefaults,
  entries: NonNullable<OpenClawConfig["agents"]>["entries"],
  ownership?: "explicit",
) {
  mocks.loadConfig.mockReturnValue({ agents: { defaults, entries, ownership } });
}

type AgentDefaults = NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>;
function statusConfig(
  primary: string,
  fallbacks: string[] = [],
  shellEnv = false,
  defaults: Partial<AgentDefaults> = {},
) {
  return {
    agents: {
      defaults: {
        model: { primary, fallbacks },
        models: Object.fromEntries([primary, ...fallbacks].map((model) => [model, {}])),
        ...defaults,
      },
    },
    models: { providers: {} },
    env: { shellEnv: { enabled: shellEnv } },
  };
}

function configureStatus(params: {
  primary: string;
  fallbacks?: string[];
  profiles?: typeof mocks.store.profiles;
  authOrder?: string[];
  providerBaseUrl?: string;
  providerModels?: ModelDefinitionConfig[];
  catalog?: unknown[];
  routeVariants?: unknown[];
  utilityModel?: AgentModelConfig;
  modelPolicyAllow?: string[];
}) {
  mocks.loadConfig.mockReturnValue({
    ...statusConfig(params.primary, params.fallbacks, false, {
      ...(params.modelPolicyAllow ? { modelPolicy: { allow: params.modelPolicyAllow } } : {}),
      utilityModel: params.utilityModel ?? "",
    }),
    ...(params.authOrder ? { auth: { order: { openai: params.authOrder } } } : {}),
    models: {
      providers: params.providerBaseUrl
        ? { openai: { baseUrl: params.providerBaseUrl, models: params.providerModels ?? [] } }
        : {},
    },
  });
  mocks.store.profiles = params.profiles ?? {};
  mocks.store.order = undefined;
  mocks.loadModelCatalog.mockResolvedValue(params.catalog ?? []);
  mocks.modelCatalogRouteVariants = params.routeVariants;
}

describe("modelsStatusCommand auth overview", () => {
  it.each([{}, { json: true }, { plain: true }])("fails --check if unset %j", async (opts) => {
    mocks.loadConfig.mockReturnValue({});
    const { runtime } = await textStatus({ check: true, ...opts });
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("checks the implicit agent's model without displaying it as the shared default", async () => {
    configureAgents(
      { model: { fallbacks: ["google/gemini-2.5-pro"] } },
      { main: { model: "anthropic/claude-sonnet-4-6" } },
    );
    const { payload, runtime } = await jsonStatus({ check: true });
    expect(payload).toMatchObject({ defaultModel: null, resolvedDefault: null });
    expect(payload.fallbacks).toEqual(["google/gemini-2.5-pro"]);
    expect(payload).not.toHaveProperty("modelConfig");
    expect(runtime.exit).toHaveBeenCalledWith(0);
    mocks.store.profiles = {};
    expect((await jsonStatus({ check: true })).runtime.exit).toHaveBeenCalledWith(1);
  });

  it("checks the implicit agent's fallback using its own alias", async () => {
    configureAgents(
      {},
      {
        main: {
          model: { primary: "anthropic/claude-sonnet-4-6", fallbacks: ["backup"] },
          models: { "google/gemini-2.5-pro": { alias: "backup" } },
        },
      },
    );
    const { payload, runtime } = await jsonStatus({ check: true });
    expect(payload.fallbacks).toEqual([]);
    expect(payload.auth.missingProvidersInUse).toEqual(["google"]);
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("checks the provider default even when the implicit agent has healthy auth", async () => {
    const google = {
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      api: "google-generative-ai",
      models: [createModel("gemini-2.5-pro")],
    };
    mocks.loadConfig.mockReturnValue({
      agents: {
        defaults: { utilityModel: "" },
        entries: { main: { model: "anthropic/claude-sonnet-4-6" } },
      },
      models: { providers: { google } },
    });
    const { payload, runtime } = await jsonStatus({ check: true });
    expect(payload.resolvedDefault).toBe("google/gemini-2.5-pro");
    expect(payload.auth.missingProvidersInUse).toEqual(["google"]);
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("fails --check when the configured default cannot be resolved", async () => {
    mocks.loadConfig.mockReturnValue(statusConfig("anthropic/"));
    const { payload } = await failingStatus();
    expect(payload.resolvedDefault).toBeNull();
  });

  it("checks the native login for routed and direct Claude CLI models", async () => {
    const primary = "anthropic/claude-sonnet-4-6";
    mocks.loadConfig.mockReturnValue(
      statusConfig(primary, ["claude-cli/claude-opus-4-6"], false, {
        models: { [primary]: { agentRuntime: { id: "claude-cli" } } },
        utilityModel: "",
      }),
    );
    mocks.store.profiles = {};
    mocks.resolveRuntimeSyntheticAuthProviderRefs.mockReturnValue(["claude-cli"]);
    mocks.resolveProviderSyntheticAuthWithPlugin.mockReturnValue({
      apiKey: "openclaw:claude-cli-native-auth",
      source: "Claude CLI native auth",
      mode: "oauth",
      nativeAuth: { runtime: "claude-cli", mode: "oauth", display: { kind: "subscription" } },
    });

    const { payload, runtime } = await jsonStatus({ check: true });

    expect(payload.auth.runtimeAuthRoutes).toMatchObject([
      { provider: "anthropic", runtime: "claude-cli", status: "usable" },
    ]);
    expect(runtime.exit).toHaveBeenCalledWith(0);
  });

  it.each([
    ["anthropic:default", "session_expired", undefined],
    ["openai:default", "auth", "wham_token_expired"],
  ] as const)(
    "reports cooldown diagnostics and recovery for %s",
    async (profileId, reason, classification) => {
      const until = Date.now() + 60_000;
      mocks.store.usageStats = {
        [profileId]: {
          cooldownUntil: until,
          cooldownReason: reason,
          cooldownClassification: classification,
        },
      };
      const { payload } = await jsonStatus();
      expect(payload.auth.unusableProfiles).toEqual([
        expect.objectContaining({
          profileId,
          kind: "cooldown",
          reason,
          ...(classification ? { classification } : {}),
        }),
      ]);
      const { text } = await textStatus();
      expectText(text, "Unavailable auth profiles", `cooldown:${classification ?? reason}`);
      if (!classification) {
        expect(payload.auth.unusableProfiles[0].recoveryHint).toBe(
          "Re-authenticate with `openclaw models auth login --provider anthropic --profile-id 'anthropic:default'`.",
        );
        expectText(
          text,
          "anthropic:default (anthropic) cooldown:session_expired",
          "openclaw models auth login --provider anthropic",
        );
      }
    },
  );

  it("keeps status metadata scoped while another operation publishes metadata", async () => {
    const scope = {
      config: mocks.loadConfig(),
      workspaceDir: "/tmp/openclaw-agent/workspace",
      env: process.env,
    };
    const catalogStarted = createDeferred();
    const releaseCatalog = createDeferred();
    let replacement: ReturnType<typeof getCurrentPluginMetadataSnapshot> = undefined;
    clearPluginMetadataLifecycleCaches();
    mocks.loadModelCatalog.mockImplementationOnce(async () => {
      replacement = getCurrentPluginMetadataSnapshot(scope);
      catalogStarted.resolve();
      await releaseCatalog.promise;
      return [];
    });
    const commandPromise = modelsStatusCommand({ json: true }, createTestRuntime());

    try {
      await catalogStarted.promise;
      expect(replacement).toBeDefined();
      expect(getCurrentPluginMetadataSnapshot(scope)).toBeUndefined();
      clearPluginMetadataLifecycleCaches();
      setCurrentPluginMetadataSnapshot(replacement!, scope);
      releaseCatalog.resolve();
      await commandPromise;

      expect(getCurrentPluginMetadataSnapshot(scope)).toBe(replacement);
    } finally {
      releaseCatalog.resolve();
      await commandPromise.catch(() => {});
      clearPluginMetadataLifecycleCaches();
    }
  });

  it.each([
    [{ probeConcurrency: "2.5" }, "--probe-concurrency must be a positive integer."],
    [{ probeTimeout: "abc" }, "--probe-timeout must be a positive number."],
    [{ json: false, plain: true }, "--probe cannot be used with --plain output."],
    [{ probeProvider: "" }, "--probe-provider requires a provider id."],
    [{ probeProvider: "  " }, "--probe-provider requires a provider id."],
    [{ probeProfile: "" }, "--probe-profile requires at least one auth profile id."],
    [{ probeProfile: " , " }, "--probe-profile requires at least one auth profile id."],
    [
      { probeProfile: ["openai:work", ""] },
      "--probe-profile requires at least one auth profile id.",
    ],
  ])("rejects invalid options %j", async (opts, message) => {
    const localRuntime = createTestRuntime();
    await expect(
      modelsStatusCommand({ json: true, probe: true, ...opts }, localRuntime),
    ).rejects.toMatchObject({ name: "ExpectedCliError", message });
    expect(mocks.runAuthProbes).not.toHaveBeenCalled();
    expect(localRuntime.log).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, []],
    ["openai:work,, openai:home,", ["openai:work", "openai:home"]],
    [
      ["openai:work", "openai:home"],
      ["openai:work", "openai:home"],
    ],
  ])("probes the profiles named by --probe-profile %j", async (probeProfile, profileIds) => {
    await jsonStatus({ probe: true, probeProfile });
    expect(mocks.runAuthProbes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ options: expect.objectContaining({ profileIds }) }),
    );
  });

  it.each([
    {
      name: "expands nested wildcard matches",
      primary: "clawrouter/anthropic/claude-haiku-4-5",
      catalog: [
        "clawrouter/anthropic/claude-haiku-4-5",
        "clawrouter/google/gemini-3.5-flash",
        "openai/gpt-5.6-sol",
      ],
      allowed: ["clawrouter/anthropic/claude-haiku-4-5"],
    },
    {
      name: "preserves restrictive wildcards without a catalog match",
      primary: "openai/gpt-5.6-sol",
      catalog: ["openai/gpt-5.6-sol"],
      allowed: ["clawrouter/anthropic/*"],
    },
  ])("$name", async ({ primary, catalog, allowed }) => {
    configureStatus({
      primary,
      modelPolicyAllow: ["clawrouter/anthropic/*"],
      catalog: catalog.map((ref) => {
        const slash = ref.indexOf("/");
        return { provider: ref.slice(0, slash), id: ref.slice(slash + 1), name: ref };
      }),
    });
    const { payload } = await jsonStatus();
    expect(JSON.stringify(payload.auth)).not.toContain("abc123");
    expect(payload.allowed).toEqual(allowed);
  });

  it("honors OPENCLAW_AGENT_DIR when no --agent override is provided", async () => {
    const { payload } = await withEnvAsync(
      { OPENCLAW_AGENT_DIR: "/tmp/openclaw-isolated-agent" },
      () => jsonStatus(),
    );

    expect(mocks.ensureAuthProfileStore).toHaveBeenCalledWith("/tmp/openclaw-isolated-agent");
    expect(payload).toMatchObject({
      agentDir: "/tmp/openclaw-isolated-agent",
      auth: { storePath: "/tmp/openclaw-isolated-agent/auth-profiles.json" },
    });
  });

  it("uses agent overrides and reports sources", async () => {
    configureAgents(
      {},
      { jeremiah: { model: { primary: "openai/gpt-4", fallbacks: ["openai/gpt-3.5"] } } },
    );
    mocks.resolveAgentDir.mockReturnValue("/tmp/openclaw-agent-custom");
    mocks.resolveEnvApiKey.mockImplementation((provider) =>
      provider === "openai"
        ? { apiKey: "synthetic-openai-key", source: "shell env: OPENAI_API_KEY" }
        : null,
    );

    const { payload } = await jsonStatus({ agent: "Jeremiah" });
    expect(payload).toMatchObject({
      agentId: "jeremiah",
      agentDir: "/tmp/openclaw-agent-custom",
      defaultModel: "openai/gpt-4",
      fallbacks: ["openai/gpt-3.5"],
      modelConfig: { defaultSource: "agent", fallbacksSource: "agent" },
    });
    expect(payload.auth.providers).toContainEqual(
      expect.objectContaining({
        provider: "openai",
        effective: { kind: "profiles", detail: "/tmp/openclaw-agent-custom/auth-profiles.json" },
      }),
    );
  });

  it("resolves model aliases in the selected agent scope", async () => {
    configureAgents(
      {
        model: { primary: "openai/gpt-default", fallbacks: [] },
        models: { "openai/gpt-shared": { alias: "shared" } },
      },
      {
        jeremiah: {
          model: { primary: "shared" },
          models: { "anthropic/claude-sonnet-4-6": { alias: "shared" } },
        },
      },
    );

    const { payload } = await jsonStatus({ agent: "jeremiah" });
    expect(payload).toMatchObject({
      defaultModel: "shared",
      resolvedDefault: "anthropic/claude-sonnet-4-6",
      aliases: { shared: "anthropic/claude-sonnet-4-6" },
    });
  });

  it("uses system-agent storage without changing unscoped model output", async () => {
    configureAgents(
      {
        model: { primary: "anthropic/claude-opus-4-6", fallbacks: [] },
        systemAgent: { agentId: "jeremiah" },
      },
      {
        main: {},
        jeremiah: { model: { primary: "openai/gpt-5.6-luna", fallbacks: ["openai/gpt-5.6-sol"] } },
      },
      "explicit",
    );

    const { payload } = await jsonStatus();
    expect(mocks.loadModelCatalog).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "jeremiah", readOnly: true }),
    );
    expect(payload).toMatchObject({
      defaultModel: "anthropic/claude-opus-4-6",
      fallbacks: [],
    });
  });

  it("rejects API-key auth for subscription-only Codex Spark", async () => {
    configureStatus({
      primary: "openai/gpt-5.3-codex-spark",
      profiles: {
        "openai:api-key": createApiKeyCredential("openai", "sk-openai-platform-only"),
      },
    });

    const { payload, text } = await failingStatus();
    expect(payload.auth.missingProvidersInUse).toEqual(["openai"]);
    expect(payload.auth.runtimeAuthRoutes).toEqual([
      codexRoute("missing", { kind: "missing", detail: "missing" }),
    ]);
    expect(text).not.toContain("set an API key env var");
  });

  it.each([
    ["native-command", "https://inference.example.com/v1", true],
    ["native-command", "http://inference.example.com/v1", false],
    ["api-key", "https://inference.example.com/v1", false],
  ] as const)("checks custom Codex %s eligibility at %s", async (auth, baseUrl, supported) => {
    mocks.store.profiles = {};
    mocks.resolveRuntimeSyntheticAuthProviderRefs.mockReturnValue(["codex"]);
    mocks.loadConfig.mockReturnValue({
      ...statusConfig("company-inference/status-model"),
      models: {
        providers: {
          "company-inference": {
            baseUrl,
            api: "openai-responses",
            auth,
            agentRuntime: { id: "codex" },
            models: [{ id: "status-model", name: "Status model" }],
          },
        },
      },
    });

    const { payload, runtime } = await jsonStatus({ check: true });
    const { text, runtime: textRuntime } = await textStatus({ check: true });
    expect(runtime.exit).toHaveBeenCalledWith(supported ? 0 : 1);
    expect(textRuntime.exit).toHaveBeenCalledWith(supported ? 0 : 1);
    if (supported) {
      expect(payload.auth.modelRouteIssues).toEqual([]);
      expect(payload.auth.missingProvidersInUse).toEqual([]);
      expect(payload.auth.runtimeAuthRoutes).toEqual([
        expect.objectContaining({
          provider: "company-inference",
          runtime: "codex",
          authProvider: "company-inference",
          status: "usable",
          effective: { kind: "synthetic", detail: "native command" },
        }),
      ]);
      expect(text).not.toContain("unsupported-codex-runtime-provider");
      expectText(text, "uses company-inference", "synthetic:native command");
    } else {
      expect(payload.auth.modelRouteIssues).toEqual([
        expect.objectContaining({ code: "unsupported-codex-runtime-provider" }),
      ]);
      expect(text).toContain("unsupported-codex-runtime-provider");
    }
  });

  it("reports usable Codex auth as unavailable when its harness plugin is quarantined", async () => {
    const payloadFailure = {
      pluginId: "codex",
      installPath: "/private/plugin",
      reason: "missing-package-dir" as const,
      detail: "missing",
    };
    mocks.runPluginPayloadSmokeCheckForManifestRecords
      .mockResolvedValueOnce({ checked: ["codex"], failures: [payloadFailure] })
      .mockResolvedValueOnce({ checked: ["codex"], failures: [payloadFailure] });
    const resolveAvailability = (params: {
      payloadFailures: Array<{ pluginId: string; reason: string }>;
    }) =>
      params.payloadFailures.some((failure) => failure.pluginId === "codex")
        ? {
            status: "unavailable",
            ownerPluginIds: ["codex", "openai"],
            reason: "owner-plugin-degraded",
            detail:
              'Agent harness "codex" owner plugin "codex" is unavailable (missing-package-dir).',
          }
        : { status: "available", ownerPluginIds: ["codex", "openai"] };
    mocks.resolveAgentHarnessRuntimeAvailability
      .mockImplementationOnce(resolveAvailability)
      .mockImplementationOnce(resolveAvailability);
    configureStatus({
      primary: "openai/gpt-5.5",
      profiles: { "openai:default": createOAuthRefreshCredential() },
    });

    const { payload, text } = await failingStatus();

    expect(payload.auth.runtimeAuthRoutes).toEqual([
      {
        ...codexRoute("unavailable"),
        authStatus: "usable",
        runtimeStatus: "unavailable",
        runtimeReason: "owner-plugin-degraded",
        runtimeDetail:
          'Agent harness "codex" owner plugin "codex" is unavailable (missing-package-dir).',
        runtimePluginIds: ["codex", "openai"],
      },
    ]);
    expectText(text, "status=unavailable", "auth=usable", "runtime=unavailable");
  });

  it("flags a utility fallback whose route needs api-key auth despite an OAuth-healthy primary", async () => {
    configureStatus({
      primary: "openai/gpt-5.5",
      utilityModel: { primary: "openai/gpt-5.5", fallbacks: ["openai/gpt-5.6"] },
      profiles: { "openai:default": createOAuthRefreshCredential() },
    });

    const { payload } = await jsonStatus({ check: true });
    expect(payload.utilityModel).toEqual({ ref: "openai/gpt-5.5", source: "config" });
    expect(payload.utilityFallbacks).toEqual(["openai/gpt-5.6"]);
    expect(payload.auth.modelRouteIssues).toEqual([
      {
        kind: "missing-auth",
        provider: "openai",
        model: "gpt-5.6",
        authRequirement: "api-key",
        message: "No usable api-key authentication is available for openai/gpt-5.6.",
      },
    ]);
  });

  it.each([
    { name: "automatic renewal", remainingMs: undefined, status: "ok" },
    { name: "healthy grant", remainingMs: 2 * 86_400_000, status: "ok" },
    { name: "ending grant", remainingMs: 3_600_000, status: "expiring" },
    { name: "ended grant", remainingMs: -1, status: "expired" },
  ] as const)("reports $name consistently in JSON and text", async ({ remainingMs, status }) => {
    const refreshExpiresAt = remainingMs === undefined ? undefined : Date.now() + remainingMs;
    configureStatus({
      primary: "xai/grok-4",
      profiles: {
        "xai:work": createOAuthRefreshCredential({
          provider: "xai",
          expires: Date.now() + 3_600_000,
          refreshExpiresAt,
        }),
      },
    });
    const { payload, runtime } = await jsonStatus({ check: true });
    expect(runtime.exit).toHaveBeenCalledWith({ ok: 0, expired: 1, expiring: 2 }[status]);
    expect(payload.auth.oauth.profiles).toEqual([
      expect.objectContaining({ profileId: "xai:work", status }),
    ]);
    const { text } = await textStatus();
    if (refreshExpiresAt !== undefined && refreshExpiresAt > Date.now()) {
      expect(text).toContain(
        `xai:work ${status} Sign in again by ${new Date(refreshExpiresAt).toISOString()}.`,
      );
    } else if (status === "ok") {
      expect(text).toContain("xai:work ok (auto-refresh configured)");
    } else {
      expect(text).toContain("xai:work Sign-in expired. Sign in again.");
    }
  });

  it.each([
    { remainingMs: 3_600_000, status: "expiring" },
    { remainingMs: -60_000, status: "expired" },
  ])("keeps MiniMax access $status without a refresh endpoint", async ({ remainingMs, status }) => {
    const expires = Date.now() + remainingMs;
    configureStatus({
      primary: "minimax-portal/MiniMax-M2.7",
      profiles: {
        "minimax-portal:legacy": createOAuthRefreshCredential({
          provider: "minimax-portal",
          expires,
        }),
        "minimax-portal:configured": createOAuthRefreshCredential({
          provider: "minimax-portal",
          expires,
          tokenEndpoint: "https://account.minimax.io/oauth2/token",
        }),
      },
    });
    expect((await jsonStatus()).payload.auth.oauth.profiles).toEqual([
      expect.objectContaining({ profileId: "minimax-portal:configured", status: "ok" }),
      expect.objectContaining({ profileId: "minimax-portal:legacy", status, expiresAt: expires }),
    ]);
  });

  it("explains a failed OAuth refresh and prints a shared model warning once", async () => {
    const primary = "openai/gpt-6.2-astra";
    const profileId = "openai:work";
    configureStatus({
      primary,
      utilityModel: primary,
      profiles: {
        [profileId]: createFailedOAuthRefreshFence(
          createOAuthRefreshFence({ profileId, credential: createOAuthRefreshCredential() }),
        ),
      },
    });
    mocks.resolveRuntimeSyntheticAuthProviderRefs.mockReturnValue(["codex"]);

    const { text } = await textStatus();
    expect.soft(text).toContain("openai:work OAuth refresh failed. Sign in again.");
    const warning = `- ${primary} [indeterminate] Auth readiness could not be confirmed for ${primary}.`;
    expect(text.split("\n").filter((line) => line === warning)).toHaveLength(1);
  });

  it("reports incompatible model routes separately in JSON and text", async () => {
    const incompatibility = {
      kind: "incompatible" as const,
      code: "platform-only-model-on-chatgpt",
      message: "gpt-5.6 is available only through OpenAI Platform API-key authentication.",
    };
    vi.spyOn(openAIModelRoutes, "resolveOpenAIModelRoutes").mockReturnValue(incompatibility);
    vi.spyOn(openAIModelRoutes, "createOpenAIModelRoutesResolver").mockReturnValue(
      () => incompatibility,
    );
    configureStatus({ primary: "openai/gpt-5.6" });

    const { payload, text } = await failingStatus();
    expect(payload.auth.missingProvidersInUse).toEqual([]);
    expect(payload.auth.modelRouteIssues).toEqual([
      {
        ...incompatibility,
        provider: "openai",
        model: "gpt-5.6",
      },
    ]);
    expectText(
      text,
      "openai/gpt-5.6",
      "platform-only-model-on-chatgpt",
      "available only through OpenAI Platform API-key authentication",
    );
  });

  it("selects ChatGPT nano when grouped physical routes put Platform first", async () => {
    const platform = {
      ...row("openai", "gpt-5.4-nano"),
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    };
    const chatGPT = {
      ...row("openai", "openai/gpt-5.4-nano"),
      api: "openai-chatgpt-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    configureStatus({
      primary: "openai/gpt-5.4-nano",
      profiles: {
        "openai:subscription": createOAuthRefreshCredential({ expires: Date.now() + 10 * 60_000 }),
      },
      authOrder: ["openai:subscription"],
      catalog: [platform],
      routeVariants: [platform, chatGPT],
    });

    const { runtime: localRuntime, payload } = await jsonStatus({ check: true });

    expect(payload.auth.missingProvidersInUse).toEqual([]);
    expect(payload.auth.modelRouteIssues).toEqual([]);
    expect(localRuntime.exit).not.toHaveBeenCalledWith(1);
  });

  // OpenAI serves nano only on the Platform API, so an OAuth-only setup is
  // reported as missing the API key it needs rather than as ready.
  it("reports an OAuth-only contract-less first-party id as missing API-key auth", async () => {
    configureStatus({
      primary: "openai/gpt-5.4-nano",
      profiles: {
        "openai:subscription": createOAuthRefreshCredential({ expires: Date.now() + 10 * 60_000 }),
      },
    });

    const { runtime: localRuntime, payload } = await jsonStatus({ check: true });

    expect(payload.auth.modelRouteIssues).toEqual([
      {
        kind: "missing-auth",
        provider: "openai",
        model: "gpt-5.4-nano",
        authRequirement: "api-key",
        message: "No usable api-key authentication is available for openai/gpt-5.4-nano.",
      },
    ]);
    expect(localRuntime.exit).toHaveBeenCalledWith(1);
  });

  it("reports an OAuth-only nano as missing API-key auth when the catalog observes a Platform row", async () => {
    configureStatus({
      primary: "openai/gpt-5.4-nano",
      profiles: {
        "openai:subscription": createOAuthRefreshCredential({ expires: Date.now() + 10 * 60_000 }),
      },
      catalog: [
        {
          id: "gpt-5.4-nano",
          name: "GPT 5.4 Nano",
          provider: "openai",
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
        },
      ],
    });

    const { runtime: localRuntime, payload } = await jsonStatus({ check: true });

    expect(payload.auth.modelRouteIssues).toEqual([
      {
        kind: "missing-auth",
        provider: "openai",
        model: "gpt-5.4-nano",
        authRequirement: "api-key",
        message: "No usable api-key authentication is available for openai/gpt-5.4-nano.",
      },
    ]);
    expect(localRuntime.exit).toHaveBeenCalledWith(1);
  });

  it("keeps model status independent of differently cased routes", async () => {
    const responsesId = "rEaDeR";
    const baseUrl = "https://models.example.test/v1";
    const providerModels = [
      createModel("Reader", undefined, { api: "openai-completions", contextWindow: 8192 }),
      createModel(responsesId, undefined, { api: "openai-responses", contextWindow: 8192 }),
      createModel("reader", undefined, { contextWindow: 8192 }),
    ];
    const catalog = providerModels.map((entry) => ({ ...entry, provider: "openai", baseUrl }));
    const fallbacks = [`openai/${responsesId}`, "openai/reader"];
    configureStatus({
      primary: "openai/Reader",
      fallbacks,
      profiles: {
        "openai:default": createApiKeyCredential("openai", "status-proof"),
      },
      providerBaseUrl: baseUrl,
      providerModels,
      catalog,
      routeVariants: catalog,
    });

    const { runtime: localRuntime, payload } = await jsonStatus({ check: true });

    expect(payload).toMatchObject({
      defaultModel: "openai/Reader",
      fallbacks,
      auth: { modelRouteIssues: [], missingProvidersInUse: [], runtimeAuthRoutes: [] },
    });
    expect(localRuntime.exit).toHaveBeenCalledWith(0);
  });

  it("handles cli backend and exact provider auth summaries", async () => {
    mocks.loadConfig.mockReturnValue(statusConfig("claude-cli/claude-sonnet-4-6", [], true));

    const { payload } = await jsonStatus();
    expect(payload.defaultModel).toBe("claude-cli/claude-sonnet-4-6");
    expect(payload.auth.missingProvidersInUse).toStrictEqual([]);

    mocks.loadConfig.mockReturnValue({
      ...statusConfig("z.ai/glm-4.7", [], true),
      models: { providers: { "z.ai": {} } },
    });
    mocks.resolveEnvApiKey.mockImplementation((provider: string) => {
      if (provider === "zai" || provider === "z.ai" || provider === "z-ai") {
        return {
          apiKey: "sk-zai-0123456789abcdefghijklmnopqrstuvwxyz", // pragma: allowlist secret
          source: "shell env: ZAI_API_KEY",
        };
      }
      return null;
    });
    const { payload: aliasPayload } = await jsonStatus();
    const providers = aliasPayload.auth.providers as Array<{ provider: string }>;
    expect(
      providers.reduce((count, provider) => count + (provider.provider === "z.ai" ? 1 : 0), 0),
    ).toBe(1);
    expect(providers.map((provider) => provider.provider)).not.toContain("zai");
  });

  it("treats plugin-owned synthetic auth as usable for models in use", async () => {
    mocks.loadConfig.mockReturnValue(statusConfig("codex/gpt-5.5"));
    mocks.resolveRuntimeSyntheticAuthProviderRefs.mockReturnValue(["codex", "unused-synthetic"]);
    mocks.resolveProviderSyntheticAuthWithPlugin.mockImplementation(
      ({ provider }: { provider: string }) =>
        provider === "codex"
          ? {
              apiKey: "codex-runtime-token",
              source: "codex-app-server",
              mode: "token",
              expiresAt: Date.now() + 60_000,
            }
          : undefined,
    );

    const { payload } = await jsonStatus();
    expect(payload.auth.missingProvidersInUse).toStrictEqual([]);
    expect(payload.auth.providers).toContainEqual(
      expect.objectContaining({
        provider: "codex",
        syntheticAuth: { value: "plugin-owned", source: "codex-app-server" },
        effective: { kind: "synthetic", detail: "codex-app-server" },
      }),
    );
    expect(JSON.stringify(payload)).not.toContain("codex-runtime-token");
    expect(
      mocks.resolveProviderSyntheticAuthWithPlugin.mock.calls.map(([arg]) => arg.provider),
    ).toStrictEqual(["codex"]);
    expect(payload.auth.providers).not.toContainEqual(
      expect.objectContaining({ provider: "unused-synthetic" }),
    );
  });

  it("does not treat declared but unresolved synthetic auth as usable", async () => {
    mocks.loadConfig.mockReturnValue(statusConfig("codex/gpt-5.5"));
    mocks.store.profiles = {};
    mocks.resolveRuntimeSyntheticAuthProviderRefs.mockReturnValue(["codex"]);

    const { runtime: localRuntime, payload } = await jsonStatus({ check: true });
    expect(payload.auth.missingProvidersInUse).toEqual([]);
    expect(payload.auth.modelRouteIssues).toEqual([
      expect.objectContaining({ kind: "indeterminate", provider: "codex" }),
    ]);
    expect(localRuntime.exit).toHaveBeenCalledWith(1);
  });

  it("reports and probes native defaults with a separate harness model", async () => {
    const primary = "anthropic/claude-opus-4-6";
    const fallbacks = ["anthropic/claude-sonnet-4-6"];
    configureAgents(
      { model: { primary, fallbacks }, utilityModel: "" },
      {
        main: {
          model: "openai/gpt-5.4",
          runtime: { type: "acp", acp: { agent: "cursor" } },
        },
      },
    );

    const { text: output } = await textStatus({ agent: "main" });

    const { payload } = await jsonStatus({
      probe: true,
      agent: "main",
      probeTimeout: "1.5",
      probeConcurrency: "1",
      probeMaxTokens: "1",
    });
    expect(mocks.runAuthProbes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        modelCandidates: [primary, ...fallbacks],
        options: expect.objectContaining({ timeoutMs: 1.5, concurrency: 1, maxTokens: 1 }),
      }),
    );
    expect(payload).toMatchObject({
      defaultModel: primary,
      resolvedDefault: primary,
      fallbacks,
      modelConfig: { defaultSource: "defaults", fallbacksSource: "defaults" },
    });
    expectText(output, "Default (defaults)", `Fallbacks (${fallbacks.length}) (defaults)`);
    expect(mocks.ensureAuthProfileStore).toHaveBeenLastCalledWith("/tmp/openclaw-agent");
  });

  it("reports rejected and unavailable provider catalog outcomes", async () => {
    mocks.loadConfig.mockReturnValue({
      ...statusConfig("anthropic/claude-opus-4-6"),
      gateway: { mode: "remote", remote: { url: "wss://selected-gateway.example" } },
      models: {
        providers: {
          ollama: { baseUrl: "http://127.0.0.1:11599", models: [] },
          xai: { baseUrl: "https://api.x.ai/v1", models: [] },
        },
      },
    });
    vi.spyOn(gateway, "isImplicitLocalGatewayTarget").mockResolvedValue(false);
    vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue({
      pid: 123,
      port: 19568,
      createdAt: "fixture",
    });
    vi.spyOn(gateway, "callGateway").mockResolvedValue({
      models: [],
      providerOutcomes: [
        { provider: "xai", profileId: "xai:work", status: "auth-rejected" },
        { provider: "offline", status: "unavailable" },
        { provider: "ollama", status: "unavailable" },
      ],
    });

    const { runtime: localRuntime, payload } = await jsonStatus();
    expect(localRuntime.error.mock.calls.flat()).toEqual([
      "Model discovery authentication was rejected for xai (profile xai:work). Open Models in the Control UI to check sign-in and catalog access, then run openclaw models list --refresh.",
      "Model discovery is unavailable for offline. Check provider credentials and models.providers.offline.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
      "Model discovery is unavailable for ollama. Check provider credentials and models.providers.ollama.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
    ]);
    expect(localRuntime.log).toHaveBeenCalledOnce();
    expect(payload).not.toHaveProperty("providerOutcomes");
    expect(String(localRuntime.log.mock.calls[0]?.[0])).not.toContain("Model discovery");
  });

  it("exits non-zero when auth is missing", async () => {
    mocks.store.profiles = {};
    const localRuntime = {
      ...createTestRuntime(),
      writeStdout: vi.fn(),
      writeJson: vi.fn(),
    };

    await modelsStatusCommand({ check: true, plain: true }, localRuntime);
    expect(localRuntime.writeStdout).toHaveBeenCalledOnce();
    expect(localRuntime.log).not.toHaveBeenCalled();
    expect(localRuntime.exit).toHaveBeenCalledWith(1);
  });
});

describe("models status output snapshots", () => {
  it.each(["configured", "missing", "native", "probe"] as const)(
    "preserves %s JSON, plain and terminal output",
    async (scenario) =>
      withEnvAsync({ TERM: "xterm" }, async () => {
        const colorLevel = chalk.level;
        chalk.level = 0;
        try {
          vi.spyOn(terminalTable, "getTerminalTableWidth").mockReturnValue(120);
          vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
          configureStatus({
            primary: "anthropic/status-primary",
            fallbacks: ["anthropic/status-fallback"],
            utilityModel: "",
            profiles: {},
          });
          if (scenario === "configured") {
            mocks.loadConfig.mockReturnValue(
              statusConfig("status", ["anthropic/status-fallback"], false, {
                models: { "anthropic/status-primary": { alias: "status" } },
                imageModel: {
                  primary: "google/status-image",
                  fallbacks: ["google/status-image-fallback"],
                },
                utilityModel: {
                  primary: "anthropic/status-utility",
                  fallbacks: ["anthropic/status-secondary"],
                },
              }),
            );
            mocks.store.profiles = {
              "anthropic:work": createApiKeyCredential("anthropic", "synthetic-status-key"),
              "google:work": createApiKeyCredential("google", "synthetic-image-key"),
            };
          }
          if (scenario === "native") {
            configureStatus({
              primary: "openai/gpt-5.5",
              profiles: {
                "openai:work": createOAuthRefreshCredential({ expires: Date.now() + 86_400_000 }),
              },
            });
            mocks.resolveRuntimeSyntheticAuthProviderRefs.mockReturnValue(["codex"]);
            mocks.resolveProviderSyntheticAuthWithPlugin.mockResolvedValue({
              apiKey: "synthetic-native-status",
              source: "native fixture",
              mode: "token",
              expiresAt: Date.now() + 86_400_000,
            });
          }
          if (scenario === "probe") {
            mocks.runAuthProbes.mockImplementation(async ({ options }) => ({
              startedAt: 0,
              finishedAt: 0,
              durationMs: 0,
              totalTargets: 1,
              options,
              results: [
                {
                  provider: "anthropic",
                  model: "anthropic/status-primary",
                  profileId: "anthropic:work",
                  label: "work",
                  source: "profile",
                  mode: "api_key",
                  status: "ok",
                  latencyMs: 12,
                },
              ],
            }));
          }
          const captured = [];
          for (const mode of ["json", "plain", "text"] as const) {
            const runtime = createTestRuntime();
            await modelsStatusCommand(
              {
                check: true,
                json: mode === "json",
                plain: mode === "plain",
                ...(scenario === "probe" && mode !== "plain" ? { probe: true } : {}),
              },
              runtime,
            );
            captured.push({
              mode,
              stdout: runtime.log.mock.calls,
              stderr: runtime.error.mock.calls,
              exit: runtime.exit.mock.calls,
            });
          }
          expect(captured).toMatchSnapshot();
        } finally {
          chalk.level = colorLevel;
        }
      }),
  );
});
