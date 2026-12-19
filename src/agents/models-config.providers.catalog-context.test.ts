import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { applyModelDefaults } from "../config/defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog.types.js";
import {
  normalizePluginDiscoveryResult,
  runProviderCatalog,
} from "../plugins/provider-discovery.js";
import {
  clearLiveCatalogCacheForTests,
  getCachedLiveCatalogValue,
} from "../plugins/provider-live-catalog-cache.js";
import type { ProviderPlugin } from "../plugins/types.js";
import { registerResolvedAgentDir, unregisterResolvedAgentDir } from "./agent-dir-registry.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
  createOAuthRefreshCredential,
} from "./auth-profiles/credential-fixtures.test-support.js";
import { OAuthRefreshFailureError } from "./auth-profiles/oauth-refresh-failure.js";
import { resolveApiKeyForProfile } from "./auth-profiles/oauth.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import {
  loadSelectedProviderAccountCatalog,
  prepareProviderCatalogRun,
} from "./models-config.providers.catalog-context.js";
import type { ProviderAuthResolver } from "./models-config.providers.secret-helpers.js";
import {
  createProviderApiKeyResolver,
  createProviderAuthResolver,
} from "./models-config.providers.secrets.js";

vi.mock("./auth-profiles/oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/oauth.js")>()),
  resolveApiKeyForProfile: vi.fn(),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const oauth = [
  { id: "oauth", label: "OAuth", kind: "oauth", run: async () => ({ profiles: [] }) },
] satisfies ProviderPlugin["auth"];
const catalogProvider = (
  id: string,
  label: string,
  run: NonNullable<ProviderPlugin["catalog"]>["run"],
  auth = oauth,
): ProviderPlugin => ({ id, label, auth, catalog: { run } });
type PrepareParams = Parameters<typeof prepareProviderCatalogRun>[0];
const prepare = (params: Omit<PrepareParams, "config" | "env" | "isActive">) =>
  prepareProviderCatalogRun({ config: {}, env: {}, isActive: () => true, ...params });

afterEach(async () => {
  await flushLogger();
  setLoggerOverride(null);
  resetLogger();
  vi.clearAllMocks();
});

it.each([
  { providerId: "openai", withChatKey: true },
  { providerId: "openai", withChatKey: false },
  {
    providerId: "openai",
    withChatKey: true,
    mediaCapability: "image" as const,
    configuredBaseUrl: "https://chat.example.test/v1",
    modelBaseUrl: "https://vision.example.test/v1",
    mediaBaseUrl: null,
  },
  {
    providerId: "openai",
    withChatKey: true,
    mediaCapability: "image" as const,
    configuredBaseUrl: "https://chat.example.test/v1",
    mediaBaseUrl: "https://ignored-entry.example.test/v1",
    capabilityBaseUrl: "https://ignored-section.example.test/v1",
    retainMediaKey: true,
  },
  {
    providerId: "lmstudio",
    withChatKey: true,
    mediaCapability: "image" as const,
    baseUrl: "http://localhost:1234/v1",
    configuredBaseUrl: "http://localhost:1234",
    modelBaseUrl: "https://vision.example.test/v1",
    mediaBaseUrl: null,
  },
  {
    providerId: "lmstudio",
    withChatKey: true,
    mediaCapability: "image" as const,
    baseUrl: "http://localhost:1234/v1",
    configuredBaseUrl: "http://localhost:1234",
    mediaBaseUrl: null,
    retainMediaKey: true,
  },
  {
    providerId: "lmstudio",
    withChatKey: true,
    mediaCapability: "image" as const,
    baseUrl: "http://localhost:1234/v1",
    configuredBaseUrl: "http://localhost:1234",
    mediaBaseUrl: "https://ignored-entry.example.test/v1",
    capabilityBaseUrl: "https://ignored-section.example.test/v1",
    retainMediaKey: true,
  },
  {
    providerId: "lmstudio",
    withChatKey: true,
    mediaCapability: "image" as const,
    baseUrl: "http://localhost:1234/v1",
    configuredBaseUrl: "http://localhost:1234",
    modelBaseUrl: "https://vision.example.test/v1",
    mediaBaseUrl: null,
    chatPin: true,
    retainMediaKey: true,
  },
])(
  "scopes media keys in $providerId catalogs to $baseUrl (model: $modelBaseUrl, media: $mediaBaseUrl, capability: $capabilityBaseUrl, chat key: $withChatKey)",
  async ({
    providerId,
    withChatKey,
    baseUrl,
    mediaBaseUrl,
    mediaCapability,
    modelBaseUrl,
    capabilityBaseUrl,
    configuredBaseUrl,
    chatPin,
    retainMediaKey,
  }) => {
    const profileId = `${providerId}:private-media`;
    const chatProfileId = `${providerId}:chat`;
    const store = createAuthProfileStoreFixture({
      [profileId]: createApiKeyCredential(providerId, "synthetic-private-key"),
      ...(withChatKey
        ? { [chatProfileId]: createApiKeyCredential(providerId, "synthetic-chat-key") }
        : {}),
    });
    const sourceConfig: OpenClawConfig = {
      auth: { order: { [providerId]: [profileId, chatProfileId] } },
      models: {
        providers: {
          [providerId]: {
            baseUrl: configuredBaseUrl ?? "https://api.openai.com/v1",
            api: "openai-completions",
            models:
              mediaCapability === "image"
                ? [
                    {
                      id: "chat-model",
                      name: "Chat",
                      input: ["text"],
                      reasoning: false,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      maxTokens: 4096,
                    },
                    {
                      id: "media-model",
                      name: "Vision",
                      input: ["text", "image"],
                      reasoning: false,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      maxTokens: 4096,
                      ...(modelBaseUrl ? { baseUrl: modelBaseUrl } : {}),
                    },
                  ]
                : [],
          },
        },
      },
      ...(chatPin
        ? { agents: { defaults: { model: `${providerId}/chat-model@${profileId}` } } }
        : {}),
      tools: {
        media: {
          ...(capabilityBaseUrl ? { image: { baseUrl: capabilityBaseUrl } } : {}),
          models: [
            {
              provider: providerId,
              model: "media-model",
              profile: profileId,
              ...(mediaBaseUrl === null
                ? {}
                : { baseUrl: mediaBaseUrl ?? "https://media.example.test/v1" }),
              capabilities: [mediaCapability ?? "audio"],
            },
          ],
        },
      },
    };
    const config = applyModelDefaults(sourceConfig);
    const expectedProfileId = retainMediaKey ? profileId : withChatKey ? chatProfileId : undefined;
    const expectedKey = retainMediaKey
      ? "synthetic-private-key"
      : withChatKey
        ? "synthetic-chat-key"
        : undefined;
    const usesLocalMarker = providerId === "lmstudio" && Boolean(configuredBaseUrl);
    vi.mocked(resolveApiKeyForProfile).mockImplementation(
      async ({ store: runtimeStore, profileId: runtimeProfileId }) => {
        const credential = runtimeStore.profiles[runtimeProfileId];
        return credential?.type === "api_key" && typeof credential.key === "string"
          ? {
              apiKey: credential.key,
              provider: credential.provider,
              profileId: runtimeProfileId,
              profileType: credential.type,
              credential,
              readCurrentCredential: null,
            }
          : null;
      },
    );
    const resolvedKeys: string[] = [];
    const outcomes: ProviderCatalogOutcome[] = [];
    const provider = catalogProvider(
      providerId,
      providerId,
      async (ctx) => {
        const auth = ctx.resolveProviderAuth(undefined, { baseUrl });
        const apiKey = ctx.resolveProviderApiKey(undefined, { baseUrl });
        expect(auth.profileId).toBe(expectedProfileId);
        expect(auth.discoveryApiKey).toBe(expectedKey);
        expect(apiKey.profileId).toBe(usesLocalMarker ? undefined : expectedProfileId);
        expect(apiKey.discoveryApiKey).toBe(usesLocalMarker ? undefined : expectedKey);
        if (usesLocalMarker) {
          expect(apiKey.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
        }
        if (!auth.discoveryApiKey) {
          return null;
        }
        const runtimeAuth = await ctx.resolveRuntimeProviderAuth?.(undefined, { baseUrl });
        expect(runtimeAuth?.profileId).toBe(expectedProfileId);
        expect(runtimeAuth?.apiKey).toBe(expectedKey);
        resolvedKeys.push(auth.discoveryApiKey);
        return {
          providers: {},
          outcomes: [{ provider: providerId, profileId: auth.profileId, status: "ready" }],
        };
      },
      [],
    );
    const resolveAuth = createProviderAuthResolver({}, store, config);
    const resolveApiKey = createProviderApiKeyResolver({}, store, config);
    const prepared = await prepareProviderCatalogRun({
      provider,
      providerIds: [providerId],
      config,
      env: {},
      agentDir: tempDirs.make("media-catalog-auth-"),
      authStore: store,
      resolveProviderAuth: (requested, options) => resolveAuth(requested ?? providerId, options),
      resolveProviderApiKey: (requested, options) =>
        resolveApiKey(requested ?? providerId, options),
      isActive: () => true,
      reportCatalogOutcome: (outcome) => outcomes.push(outcome),
    });
    await runProviderCatalog(prepared);
    expect(resolvedKeys).toEqual(expectedKey ? [expectedKey] : []);
    expect(outcomes).toEqual(
      expectedProfileId
        ? [{ provider: providerId, profileId: expectedProfileId, status: "ready" }]
        : [],
    );
    expect(store.profiles[profileId]).toEqual(
      createApiKeyCredential(providerId, "synthetic-private-key"),
    );
  },
);

it("does not reinterpret an excluded runtime binding as a literal key", async () => {
  const profileId = "openai:bound";
  const store = createAuthProfileStoreFixture({
    [profileId]: createApiKeyCredential("openai", "synthetic-bound-key"),
  });
  const config: OpenClawConfig = {
    models: {
      providers: {
        openai: { baseUrl: "https://api.openai.com/v1", apiKey: profileId, models: [] },
      },
    },
  };
  const resolveAuth = createProviderAuthResolver({}, store, config);
  const resolveApiKey = createProviderApiKeyResolver({}, store, config);
  const provider = catalogProvider(
    "openai",
    "OpenAI",
    async (ctx) => {
      expect(
        await ctx.resolveRuntimeProviderAuth!("openai", { excludeProfileIds: [profileId] }),
      ).toBeUndefined();
      return null;
    },
    [],
  );
  const prepared = await prepareProviderCatalogRun({
    provider,
    config,
    env: {},
    authStore: store,
    agentDir: tempDirs.make("excluded-catalog-binding-"),
    resolveProviderAuth: (id, options) => resolveAuth(id ?? "openai", options),
    resolveProviderApiKey: (id, options) => resolveApiKey(id ?? "openai", options),
    isActive: () => true,
  });
  await runProviderCatalog(prepared);
});

it("keeps empty-auth runtime fallback inside the catalog's filtered store", async () => {
  const profileId = "openai:private-transcription";
  const credential = createOAuthRefreshCredential({ access: "synthetic-runtime-key" });
  const store = createAuthProfileStoreFixture({
    [profileId]: createApiKeyCredential("openai", "synthetic-private-key"),
    "openai:runtime": credential,
  });
  const config: OpenClawConfig = {
    auth: { order: { openai: [profileId, "openai:runtime"] } },
    tools: {
      media: {
        models: [
          { provider: "openai", model: "whisper-1", profile: profileId, capabilities: ["audio"] },
        ],
        audio: { baseUrl: "https://speech.example.test/v1" },
      },
    },
  };
  vi.mocked(resolveApiKeyForProfile).mockResolvedValue({
    apiKey: "synthetic-runtime-key",
    provider: "openai",
    profileId: "openai:runtime",
    profileType: "oauth",
    credential,
    readCurrentCredential: null,
  });
  const provider = catalogProvider(
    "openai",
    "OpenAI",
    async (ctx) => {
      const auth = await ctx.resolveRuntimeProviderAuth?.();
      expect(auth).toMatchObject({
        mode: "oauth",
        profileId: "openai:runtime",
        apiKey: "synthetic-runtime-key",
      });
      return null;
    },
    [],
  );
  const prepared = await prepareProviderCatalogRun({
    provider,
    config,
    env: {},
    agentDir: tempDirs.make("media-runtime-catalog-auth-"),
    authStore: store,
    resolveProviderAuth: () => ({ mode: "none", apiKey: undefined, source: "none" }),
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    isActive: () => true,
  });
  await runProviderCatalog(prepared);
  expect(resolveApiKeyForProfile).toHaveBeenCalledTimes(1);
  expect(resolveApiKeyForProfile).toHaveBeenCalledWith(
    expect.objectContaining({
      profileId: "openai:runtime",
      store: expect.objectContaining({ profiles: { "openai:runtime": credential } }),
    }),
  );
  expect(Object.keys(store.profiles)).toEqual([profileId, "openai:runtime"]);
});

it("revalidates selected-account authority before consuming an awaited discovery result", async () => {
  const agentDir = tempDirs.make("selected-catalog-authority-");
  const entered = createDeferred();
  const release = createDeferred();
  const revoked = new Error("Session changed during selected-account discovery");
  const beforeRequest = vi.fn();
  let current = true;
  const readCredential = vi.fn(() => "synthetic-key");
  const authStore = createAuthProfileStoreFixture({
    "fixture:selected": createApiKeyCredential("fixture", "synthetic-key"),
  });
  Object.defineProperty(authStore.profiles["fixture:selected"], "key", { get: readCredential });
  const readOutcomes = vi.fn(() => [
    { provider: "fixture", profileId: "fixture:selected", status: "ready" as const },
  ]);
  const request = loadSelectedProviderAccountCatalog({
    provider: catalogProvider(
      "fixture",
      "Fixture",
      async (context) => {
        entered.resolve();
        await release.promise;
        context.resolveProviderAuth();
        context.resolveProviderApiKey();
        return {
          provider: { baseUrl: "https://fixture.example.test/v1", models: [] },
          get outcomes() {
            return readOutcomes();
          },
        };
      },
      [],
    ),
    providerId: "fixture",
    profileId: "fixture:selected",
    authStore,
    config: {},
    agentDir,
    workspaceDir: agentDir,
    isCurrent: () => true,
    beforeRequest,
    assertCurrent: () => {},
    withCurrent: async <T>(consume: () => T): Promise<Awaited<T>> => {
      await Promise.resolve();
      if (!current) {
        throw revoked;
      }
      return await consume();
    },
  });
  void request.catch(() => {});
  try {
    await awaitGateBeforeSettlement(entered.promise, request, "Discovery did not start");
    expect(beforeRequest).not.toHaveBeenCalled();
    const preparedReads = readCredential.mock.calls.length;
    expect(preparedReads).toBeGreaterThan(0);
    current = false;
    release.resolve();
    await expect(request).rejects.toBe(revoked);
    expect(readOutcomes).not.toHaveBeenCalled();
    expect(readCredential).toHaveBeenCalledTimes(preparedReads);
  } finally {
    release.resolve();
    await request.catch(() => {});
  }
});

it.each(["api_key", "oauth"] as const)(
  "keeps an explicitly selected %s account ahead of the configured provider key",
  async (type) => {
    const profileId = "openai:selected";
    const credential =
      type === "api_key"
        ? createApiKeyCredential("openai", "synthetic-selected-key")
        : createOAuthRefreshCredential({
            access: "synthetic-selected-token",
            expires: Date.now() + 60_000,
          });
    const config: OpenClawConfig = {
      tools: {
        media: {
          models: [
            { provider: "openai", model: "whisper-1", profile: profileId, capabilities: ["audio"] },
          ],
          audio: { baseUrl: "https://speech.example.test/v1" },
        },
      },
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            auth: "api-key" as const,
            apiKey: "synthetic-unselected-config-key",
            models: [],
          },
        },
      },
    };
    const provider = catalogProvider(
      "openai",
      "OpenAI",
      async (ctx) => {
        const auth = ctx.resolveProviderAuth("openai");
        expect(auth.profileId).toBe(profileId);
        expect(auth.mode).toBe(type);
        expect(auth.discoveryApiKey).toBe(
          type === "api_key" ? "synthetic-selected-key" : "synthetic-selected-token",
        );
        expect(ctx.config).toBe(config);
        return { providers: {}, outcomes: [{ provider: "openai", profileId, status: "ready" }] };
      },
      [],
    );
    const result = await loadSelectedProviderAccountCatalog({
      provider,
      providerId: "openai",
      profileId,
      authStore: createAuthProfileStoreFixture({ [profileId]: credential }),
      config,
      agentDir: tempDirs.make("selected-catalog-config-key-"),
      workspaceDir: "/fixture/workspace",
      isCurrent: () => true,
      assertCurrent: () => {},
    });
    expect(result).toEqual([{ provider: "openai", profileId, status: "ready" }]);
  },
);

it("bypasses a selected account's HTTP cache on explicit refresh", async () => {
  clearLiveCatalogCacheForTests();
  const agentDir = tempDirs.make("selected-catalog-refresh-");
  let cyber: Array<"daybreak_blue" | "daybreak_red"> = ["daybreak_blue"];
  const load = vi.fn(async () => cyber);
  const provider = catalogProvider(
    "fixture",
    "Fixture",
    async () => ({
      provider: { baseUrl: "https://fixture.example.test/v1", models: [] },
      outcomes: [
        {
          provider: "fixture",
          profileId: "fixture:selected",
          status: "ready",
          modelAccessPrograms: [
            {
              modelId: "same-model",
              runtimeId: "openclaw",
              cyber: await getCachedLiveCatalogValue({
                keyParts: ["selected-account-refresh", agentDir],
                load,
                ttlMs: 60_000,
              }),
            },
          ],
        },
      ],
    }),
    [],
  );
  const read = (refresh: boolean) =>
    loadSelectedProviderAccountCatalog({
      provider,
      providerId: "fixture",
      profileId: "fixture:selected",
      authStore: createAuthProfileStoreFixture({
        "fixture:selected": createApiKeyCredential("fixture", "synthetic-key"),
      }),
      config: {},
      agentDir,
      workspaceDir: agentDir,
      refresh,
      isCurrent: () => true,
      assertCurrent: () => {},
    });
  try {
    expect((await read(false))[0]?.modelAccessPrograms?.[0]?.cyber).toEqual(["daybreak_blue"]);
    cyber = [];
    expect((await read(true))[0]?.modelAccessPrograms?.[0]?.cyber).toEqual([]);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    clearLiveCatalogCacheForTests();
  }
});

it("does not start OAuth refresh after catalog preparation closes during runtime loading", async () => {
  let active = true;
  await prepareProviderCatalogRun({
    provider: catalogProvider("openai", "OpenAI", async () => null),
    config: {},
    env: {},
    agentDir: tempDirs.make("catalog-oauth-closed-"),
    authStore: createAuthProfileStoreFixture({
      "openai:selected": createOAuthRefreshCredential({ expires: 1 }),
    }),
    resolveProviderAuth: () => {
      queueMicrotask(() => {
        active = false;
      });
      return { apiKey: undefined, profileId: "openai:selected", mode: "oauth", source: "profile" };
    },
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    isActive: () => active,
  });
  expect(resolveApiKeyForProfile).not.toHaveBeenCalled();
});

it("preserves caller exclusions after an OAuth preparation failure", async () => {
  const failedProfile = "openai:expired";
  const excludedProfile = "openai:excluded";
  const store = createAuthProfileStoreFixture({
    [failedProfile]: createOAuthRefreshCredential({ expires: 1 }),
    [excludedProfile]: createApiKeyCredential("openai", "synthetic-excluded-key"),
    "openai:allowed": createApiKeyCredential("openai", "synthetic-allowed-key"),
  });
  const config: OpenClawConfig = {
    auth: { order: { openai: [failedProfile, excludedProfile, "openai:allowed"] } },
  };
  vi.mocked(resolveApiKeyForProfile).mockRejectedValue(new Error("synthetic refresh failure"));
  const resolveAuth = createProviderAuthResolver({}, store, config);
  const prepared = await prepareProviderCatalogRun({
    provider: catalogProvider("openai", "OpenAI", async (ctx) => {
      expect(
        ctx.resolveProviderAuth(undefined, { excludeProfileIds: [excludedProfile] }),
      ).toMatchObject({ profileId: "openai:allowed", discoveryApiKey: "synthetic-allowed-key" });
      return null;
    }),
    config,
    env: {},
    agentDir: tempDirs.make("catalog-oauth-exclusions-"),
    authStore: store,
    resolveProviderAuth: (providerId, options) => resolveAuth(providerId ?? "openai", options),
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    isActive: () => true,
  });
  await runProviderCatalog(prepared);
  expect(resolveApiKeyForProfile).toHaveBeenCalledTimes(1);
});

it("passes refreshed OAuth grant metadata to the catalog", async () => {
  const agentDir = tempDirs.make("catalog-oauth-grant-");
  const profileId = "openai:sharing";
  const credential = createOAuthRefreshCredential({
    expires: 1,
    authFlow: "chatgpt-token-sharing",
  });
  const store = createAuthProfileStoreFixture({ [profileId]: credential });
  const refreshed = {
    ...credential,
    access: "refreshed-access",
    expires: Date.now() + 600_000,
    authFlow: undefined,
  };
  vi.mocked(resolveApiKeyForProfile).mockResolvedValue({
    apiKey: refreshed.access,
    provider: credential.provider,
    profileId,
    profileType: "oauth",
    credential: refreshed,
    readCurrentCredential: null,
  });
  let observedAuth: ReturnType<ProviderAuthResolver> | undefined;
  const provider = catalogProvider("openai", "OpenAI", async (ctx) => {
    observedAuth = ctx.resolveProviderAuth(undefined, { oauthMarker: "oauth-marker" });
    return null;
  });
  const prepared = await prepare({
    provider,
    agentDir,
    authStore: store,
    resolveProviderAuth: (_providerId, options) => ({
      apiKey: options?.oauthMarker,
      discoveryApiKey: credential.access,
      authFlow: credential.authFlow,
      profileId,
      mode: "oauth",
      source: "profile",
    }),
    resolveProviderApiKey: () => ({ apiKey: undefined }),
  });
  await runProviderCatalog(prepared);
  expect(observedAuth).toEqual({
    apiKey: "oauth-marker",
    discoveryApiKey: refreshed.access,
    authFlow: undefined,
    profileId,
    mode: "oauth",
    source: "profile",
  });
});

it.each([true, false])(
  "reports failed OAuth preparation with the resulting catalog (API-key fallback: %s)",
  async (withApiKey) => {
    const agentDir = tempDirs.make("catalog-oauth-diagnostic-");
    const logFile = path.join(agentDir, "catalog.log");
    const profileId = "fixture:owner";
    const refresh = "synthetic-refresh-secret-that-must-not-be-logged";
    const store = createAuthProfileStoreFixture({
      [profileId]: createOAuthRefreshCredential({
        provider: "fixture",
        refresh,
        expires: 1,
      }),
    });
    const selectedCredentials: Array<string | undefined> = [];
    const provider = catalogProvider("fixture", "Fixture", async (ctx) => {
      const auth = ctx.resolveProviderAuth();
      if (auth.preparationFailed) {
        return null;
      }
      selectedCredentials.push(auth.discoveryApiKey);
      return {
        provider: {
          baseUrl: `https://catalog.example.test/v1?api_key=${refresh}`,
          models: [],
        },
      };
    });
    vi.mocked(resolveApiKeyForProfile).mockRejectedValue(
      new OAuthRefreshFailureError({
        provider: "fixture",
        profileId,
        message: `invalid_grant refresh_token=${refresh}`,
      }),
    );
    const outcomes: ProviderCatalogOutcome[] = [];
    await fs.writeFile(logFile, "");
    setLoggerOverride({ file: logFile, level: "warn", consoleLevel: "silent" });
    const resolveAuth: ProviderAuthResolver = (_provider, options) =>
      options?.excludeProfileIds?.includes(profileId)
        ? {
            apiKey: withApiKey ? "fallback-api-key" : undefined,
            discoveryApiKey: withApiKey ? "fallback-api-key" : undefined,
            mode: withApiKey ? "api_key" : "none",
            source: "none",
          }
        : { apiKey: undefined, mode: "oauth", source: "profile", profileId };
    const directoryOwner = { agentId: withApiKey ? "worker" : "main", agentDir };
    registerResolvedAgentDir(directoryOwner);
    try {
      const prepared = await prepare({
        provider,
        agentDir,
        authStore: store,
        resolveProviderAuth: (providerId, options) =>
          resolveAuth(providerId ?? provider.id, options),
        resolveProviderApiKey: () => ({ apiKey: withApiKey ? "fallback-api-key" : undefined }),
        reportCatalogOutcome: (outcome) => outcomes.push(outcome),
      });
      const result = await runProviderCatalog(prepared);
      const finalized = prepared.finalizeCatalogResult?.(result) ?? result;
      const providers = normalizePluginDiscoveryResult({ provider, result: finalized });
      await flushLogger();
      const records = (await fs.readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const diagnostics = records.filter((record) =>
        String(record["0"]).includes("agents/model-providers"),
      );
      expect(diagnostics).toHaveLength(1);
      const diagnostic = String(diagnostics[0]?.["1"]);
      expect(diagnostic).toContain(profileId);
      expect(diagnostic).toContain("invalid_grant");
      expect(diagnostic).toContain("models auth login --provider fixture");
      expect(diagnostic).toContain(`--agent '${directoryOwner.agentId}'`);
      expect(diagnostic).toContain(`--profile-id '${profileId}'`);
      expect(diagnostic).not.toContain(refresh);
      if (withApiKey) {
        expect(selectedCredentials).toEqual(["fallback-api-key"]);
        expect(providers.fixture?.baseUrl).toBe(
          `https://catalog.example.test/v1?api_key=${refresh}`,
        );
        expect(diagnostic).toContain("https://catalog.example.test");
        expect(outcomes).toEqual([]);
      } else {
        expect(selectedCredentials).toEqual([]);
        expect(providers).toEqual({});
        expect(outcomes).toEqual([{ provider: "fixture", profileId, status: "unavailable" }]);
      }
    } finally {
      unregisterResolvedAgentDir(directoryOwner);
    }
  },
);
