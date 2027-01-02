import assert from "node:assert/strict";
import type { OpenClawPluginApi, ProviderCatalogContext } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/provider-onboard";
import { createNonExitingRuntime } from "openclaw/plugin-sdk/runtime-env";
import { createProviderUsageFetch, makeResponse } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const providerAuthRuntimeMocks = vi.hoisted(() => ({
  resolveApiKeyForProvider: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", () => providerAuthRuntimeMocks);

import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildLiveXaiOAuthProvider, buildLiveXaiProvider } from "./provider-catalog.js";
import { applyXaiRuntimeModelCompat } from "./runtime-model-compat.js";
import setupPlugin from "./setup-api.js";
import { captureXaiRequest } from "./test-helpers.js";

type XaiAutoEnableProbe = Parameters<OpenClawPluginApi["registerAutoEnableProbe"]>[0];

function registerXaiAutoEnableProbe(): XaiAutoEnableProbe {
  const registerAutoEnableProbe = vi.fn<(probe: XaiAutoEnableProbe) => void>();
  setupPlugin.register(createTestPluginApi({ registerAutoEnableProbe }));
  const probe = registerAutoEnableProbe.mock.calls[0]?.[0];
  assert(probe, "expected xAI setup plugin to register an auto-enable probe");
  return probe;
}

type XaiBilledToolName = "code_execution" | "x_search";

function billedToolFactory(name: XaiBilledToolName) {
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  plugin.register(createTestPluginApi({ registerTool }));
  const factory = registerTool.mock.calls.find(([, opts]) => opts?.name === name)?.[0];
  assert(typeof factory === "function", `Expected ${name} to register a tool factory`);
  return factory;
}

function createXaiBilledToolConfig(name: XaiBilledToolName, enabled?: boolean) {
  const config = {
    [name === "code_execution" ? "codeExecution" : "xSearch"]:
      enabled === undefined ? {} : { enabled },
  };
  return { plugins: { entries: { xai: { config } } } };
}

function mockXaiRuntimeOAuth() {
  providerAuthRuntimeMocks.resolveApiKeyForProvider.mockResolvedValue({
    apiKey: "xai-oauth-token",
    mode: "oauth",
    source: "profile:xai-profile",
    profileId: "xai-profile",
  });
}

function stubXaiFetch(respond: () => Response) {
  const fetchMock = vi.fn<typeof fetch>(async () => respond());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function stubXaiModels(...data: unknown[]) {
  return stubXaiFetch(() => Response.json({ data }));
}

type XaiTestAuthQuery = { credentialType?: "api_key" | "oauth" | "token" };

function xaiToolContext(
  name: XaiBilledToolName,
  provider: string | undefined,
  enabled?: boolean,
  hasAuth = true,
  credentialType: "api_key" | "oauth" = "api_key",
) {
  const matches = (id: string, query?: XaiTestAuthQuery) =>
    hasAuth &&
    id === "xai" &&
    (query?.credentialType === undefined || query.credentialType === credentialType);
  return {
    config: createXaiBilledToolConfig(name, enabled),
    activeModel: provider === undefined ? {} : { provider },
    hasAuthForProvider: (id: string, query?: XaiTestAuthQuery) => matches(id, query),
    resolveApiKeyForProvider: async (id: string, query?: XaiTestAuthQuery) =>
      matches(id, query) ? "xai-test-key" : undefined,
  };
}

function catalogContext(
  auth: ReturnType<ProviderCatalogContext["resolveProviderAuth"]>,
  config: OpenClawConfig = {},
) {
  return {
    config,
    env: {},
    resolveProviderAuth: () => auth,
    resolveProviderApiKey: () => ({ apiKey: "env-xai-key", discoveryApiKey: "env-xai-key" }),
  };
}

async function runXaiCatalog(options: { auth?: "none" } = {}) {
  const provider = await registerSingleProviderPlugin(plugin);
  const result = await provider.catalog?.run({
    ...catalogContext(
      options.auth === "none"
        ? { apiKey: undefined, discoveryApiKey: undefined, mode: "none", source: "none" }
        : {
            apiKey: undefined,
            discoveryApiKey: "stale-oauth-token",
            mode: "oauth",
            source: "profile",
            profileId: "xai-profile",
          },
      { models: {} },
    ),
    agentDir: "/agent",
    workspaceDir: "/workspace",
  });
  assert(result && "provider" in result, "expected xAI catalog provider result");
  return { provider, result: result.provider };
}

describe("xai provider plugin", () => {
  let registeredProvider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;
  beforeEach(async () => {
    clearLiveCatalogCacheForTests();
    providerAuthRuntimeMocks.resolveApiKeyForProvider
      .mockReset()
      .mockRejectedValue(new Error("No runtime credential"));
    vi.stubEnv("XAI_API_KEY", "");
    registeredProvider = await registerSingleProviderPlugin(plugin);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const proxyUrl = "https://cli-chat-proxy.grok.com/v1";
  const apiUrl = "https://api.x.ai/v1";
  it.each([
    ["oauth", undefined, proxyUrl, "oauth"],
    ["token", proxyUrl, proxyUrl, "token"],
    ["token", apiUrl, apiUrl, undefined],
    ["api_key", undefined, apiUrl, undefined],
  ] as const)(
    "keeps the static catalog on the selected %s route (%s)",
    async (mode, baseUrl, expectedUrl, expectedAuth) => {
      const result = await registeredProvider.staticCatalog?.run(
        catalogContext(
          { mode, source: "profile", apiKey: undefined, discoveryApiKey: "selected-fixture" },
          baseUrl ? { models: { providers: { xai: { baseUrl, models: [] } } } } : {},
        ),
      );
      assert(result && "provider" in result, "expected a static xAI catalog");
      expect([result.provider.baseUrl, result.provider.auth]).toEqual([expectedUrl, expectedAuth]);
    },
  );

  it.each([
    { name: "an existing selection", primary: "xai/grok-4.5", expected: "xai/grok-4.5" },
    { name: "a fresh selection", primary: undefined, expected: "xai/grok-4.7" },
  ])("applies registered API-key setup with $name", async ({ primary, expected }) => {
    const method = registeredProvider.auth.find((entry) => entry.id === "api-key");
    assert(method?.runNonInteractive, "expected the non-interactive xAI API-key method");
    const fallbacks = ["xai/grok-4.3", "xai/grok-build-0.1"];
    const pinned = { alias: "Pinned", params: { temperature: 0.7 } };
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: { ...(primary ? { primary } : {}), fallbacks: [...fallbacks] },
          models: { "xai/grok-4.5": structuredClone(pinned) },
        },
      },
    };
    const result = await method.runNonInteractive({
      authChoice: "xai-api-key",
      config,
      baseConfig: config,
      opts: {},
      runtime: createNonExitingRuntime(),
      resolveApiKey: async () => ({ key: "synthetic-existing-profile", source: "profile" }),
      toApiKeyCredential: () => {
        throw new Error("Existing profile must not be rewritten");
      },
    });
    expect(result?.agents?.defaults?.model).toEqual({ primary: expected, fallbacks });
    expect(result?.agents?.defaults?.models?.["xai/grok-4.5"]).toEqual(pinned);
  });

  it("registers SuperGrok usage through xAI OAuth only", async () => {
    const credentials = { token: "oauth-token", accountId: "acct", email: "user@example.com" };
    const apiKey = vi.fn();
    const context = {
      config: {},
      agentDir: "/agent",
      env: {},
      provider: "xai",
      resolveOAuthToken: vi.fn(async () => credentials),
      resolveApiKeyFromConfigAndStore: apiKey,
      resolveApiKeyCandidatesFromConfigAndStore: vi.fn(),
    };

    await expect(registeredProvider.resolveUsageAuth?.(context)).resolves.toEqual(credentials);

    expect(apiKey).not.toHaveBeenCalled();
    await expect(
      registeredProvider.resolveUsageAuth?.({
        ...context,
        env: { XAI_API_KEY: "xai-api-key" },
        resolveOAuthToken: vi.fn(async () => null),
      }),
    ).resolves.toEqual({ handled: true });
    expect(manifest.contracts).toMatchObject({ usageProviders: ["xai"] });
    expect(registeredProvider.fetchUsageSnapshot).toEqual(expect.any(Function));
  });

  it.each(["", "oauth:xai"])(
    "ignores anonymous and marker-only beta listings (%s)",
    async (key) => {
      const fetchGuard: LiveModelCatalogFetchGuard = async () => ({
        response: Response.json({ data: [{ id: "grok-4.7" }, { id: "grok-5-beta" }] }),
        finalUrl: "https://api.x.ai/v1/models",
        release: async () => undefined,
      });
      const api = await buildLiveXaiProvider({ apiKey: key, fetchGuard });
      const subscription = await buildLiveXaiOAuthProvider({ discoveryApiKey: key, fetchGuard });
      for (const provider of [api, subscription]) {
        expect(provider.models.map(({ id }) => id)).toEqual(["grok-4.7"]);
      }
    },
  );

  it("shows every chat model the xAI API-key listing returns", async () => {
    const chatModels = ["grok-4.7", "grok-5-preview"];
    const release = vi.fn(async () => undefined);
    const fetchGuard: LiveModelCatalogFetchGuard = vi.fn(async () => ({
      response: Response.json({
        data: [
          ...chatModels
            .toReversed()
            .map((id) => ({ id, object: "model", capabilities: { chat: true } })),
          { id: "grok-4.20-multi-agent-0309", object: "model", capabilities: { chat: true } },
          { id: "grok-imagine-image", object: "model", modalities: { output: ["image"] } },
          { id: "grok-imagine-video", object: "model", modalities: { output: ["video"] } },
        ],
      }),
      finalUrl: "https://api.x.ai/v1/models",
      release,
    }));

    const provider = await buildLiveXaiProvider({ apiKey: "xai-key", fetchGuard });
    expect(
      provider.models.filter((model) => model.inference?.chat !== false).map((model) => model.id),
    ).toEqual(chatModels);
    const fetchParams = vi.mocked(fetchGuard).mock.calls[0]?.[0];
    expect(fetchParams?.url).toBe("https://api.x.ai/v1/models");
    expect(new Headers(fetchParams?.init?.headers).get("Authorization")).toBe("Bearer xai-key");
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    ["Grok proxy", "https://cli-chat-proxy.grok.com/v1", true, undefined, undefined],
    ["native API", "https://api.x.ai/v1", false, undefined, undefined],
    ["unavailable Grok token", "https://cli-chat-proxy.grok.com/v1", true, false, false],
    ["runtime-materialized Grok token", "https://cli-chat-proxy.grok.com/v1", true, true, false],
  ])(
    "keeps token catalog discovery on the $0",
    async (_route, baseUrl, subscription, resolves = true, prepared = true) => {
      const apiKey = "selected-xai-token";
      const profileId = "xai:selected-token";
      providerAuthRuntimeMocks.resolveApiKeyForProvider.mockResolvedValue({
        apiKey,
        mode: "token",
        profileId,
        source: `profile:${profileId}`,
      });
      if (!resolves) {
        providerAuthRuntimeMocks.resolveApiKeyForProvider.mockRejectedValue(
          new Error("Token unavailable"),
        );
      }
      const fetchMock = stubXaiModels({ id: "grok-4.3", api_backend: "responses" });
      const result = await registeredProvider.catalog?.run(
        catalogContext(
          {
            apiKey: prepared ? apiKey : "MISSING_GROK_TOKEN",
            discoveryApiKey: prepared ? apiKey : undefined,
            mode: "token",
            profileId,
            source: "profile",
          },
          { models: { providers: { xai: { baseUrl, auth: "token", models: [] } } } },
        ),
      );
      if (!resolves && !prepared) {
        expect(result).toEqual({
          providers: {},
          outcomes: [{ provider: "xai", profileId, status: "unavailable" }],
        });
        expect(fetchMock).not.toHaveBeenCalled();
        return;
      }
      assert(result && "provider" in result, "expected xAI token catalog");
      expect(result.provider.baseUrl).toBe(baseUrl);
      expect(result.provider.auth).toBe(subscription ? "token" : undefined);
      expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([`${baseUrl}/models`]);
      for (const [, init] of fetchMock.mock.calls) {
        expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${apiKey}`);
      }
    },
  );

  const sourceSymbol = Symbol("profile");
  const profileDefaults = {
    models: [
      { id: "grok-4.3", compat: { defaultThinkingLevel: "high", [sourceSymbol]: true } },
      { id: "grok-4.7", compat: { defaultThinkingLevel: "low", [sourceSymbol]: true } },
      { id: "absent", compat: { defaultThinkingLevel: "low", [sourceSymbol]: true } },
    ],
  } as const;

  it.each(["api_key", "oauth", "token"] as const)(
    "applies exact admitted defaults outside the %s catalog cache",
    async (mode) => {
      const subscription = mode !== "api_key";
      if (mode === "oauth") {
        mockXaiRuntimeOAuth();
      }
      const baseUrl = subscription ? proxyUrl : apiUrl;
      const ctx = catalogContext(
        { apiKey: "catalog-fixture", discoveryApiKey: "catalog-fixture", mode, source: "profile" },
        { models: { providers: { xai: { baseUrl, models: [] } } } },
      );
      const fetchMock = stubXaiModels(
        { id: "grok-4.3", api_backend: "responses" },
        { id: "grok-4.3-preview", api_backend: "responses" },
        {
          id: "grok-4.7",
          api_backend: "responses",
          supports_reasoning_effort: true,
          reasoning_efforts: ["low", "medium", "high", "xhigh"],
        },
      );
      for (const enabled of [true, false]) {
        const request = { ...ctx, manifestModelDefaults: enabled ? profileDefaults : undefined };
        for (const hook of [registeredProvider.staticCatalog, registeredProvider.catalog]) {
          const result = await hook?.run(request);
          assert(result && "provider" in result);
          const { provider } = result;
          expect(provider.baseUrl).toBe(baseUrl);
          const live = hook === registeredProvider.catalog;
          const account = live && subscription;
          const ids = provider.models.map((row) => row.id);
          expect(ids).not.toContain("absent");
          if (live) {
            expect(ids).toContain("grok-4.3-preview");
          }
          const marked = provider.models.filter((row) =>
            Reflect.has(row.compat ?? {}, sourceSymbol),
          );
          expect(marked.map((row) => row.id).toSorted()).toEqual(
            !enabled ? [] : account ? ["grok-4.3"] : ["grok-4.3", "grok-4.7"],
          );
          const compat = (id: string) => provider.models.find((row) => row.id === id)?.compat;
          expect(compat("grok-4.3")?.defaultThinkingLevel).toBe(enabled ? "high" : "low");
          const frontier = compat("grok-4.7");
          if (account) {
            expect(frontier?.supportedReasoningEfforts).toEqual(["low", "medium", "high", "xhigh"]);
            expect(frontier).not.toHaveProperty("defaultThinkingLevel");
            expect(frontier).not.toHaveProperty("thinkingLevels");
          } else {
            expect(frontier?.defaultThinkingLevel).toBe(enabled ? "low" : "high");
          }
        }
      }
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { supported: true, efforts: ["none", "low", "medium", "high"], account: true },
    { supported: true, efforts: ["none", "high"], account: true },
    { supported: true, efforts: ["unknown"], account: false },
    { supported: false, efforts: ["high"], account: false },
    { supported: undefined, efforts: ["high"], account: false },
  ])(
    "applies the Grok 4.3 default only outside a validated subscription list ($supported, $efforts)",
    async ({ supported, efforts, account }) => {
      mockXaiRuntimeOAuth();
      const fetchMock = stubXaiModels({
        id: "grok-4.3",
        api_backend: "responses",
        supports_reasoning_effort: supported,
        reasoning_efforts: efforts,
      });
      for (const enabled of [true, false]) {
        const result = await registeredProvider.catalog?.run({
          ...catalogContext({ apiKey: undefined, mode: "oauth", source: "profile" }),
          manifestModelDefaults: enabled ? profileDefaults : undefined,
        });
        assert(result && "provider" in result);
        expect(result.provider.models.map((row) => row.id)).toEqual(["grok-4.3"]);
        const compat = result.provider.models[0]?.compat;
        expect(Reflect.has(compat ?? {}, sourceSymbol)).toBe(enabled && !account);
        if (account) {
          expect(compat?.supportedReasoningEfforts).toEqual(efforts);
          expect(compat).not.toHaveProperty("thinkingLevels");
          expect(compat).not.toHaveProperty("defaultThinkingLevel");
        } else {
          expect(compat?.defaultThinkingLevel).toBe(enabled ? "high" : "low");
        }
      }
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["grok-4.7", "high", false],
    ["grok-4.7", "high", true],
    ["grok-4.3", "low", false],
    ["grok-4.3", "low", true],
  ] as const)(
    "keeps ambiguous %s subscription rows unmarked (default %s, listed first %s)",
    async (id, level, first) => {
      mockXaiRuntimeOAuth();
      const model = { id, api_backend: "responses" };
      const listed = {
        ...model,
        supports_reasoning_effort: true,
        reasoning_efforts: ["low", "medium"],
      };
      stubXaiModels(...(first ? [listed, model] : [model, listed]));
      const result = await registeredProvider.catalog?.run({
        ...catalogContext({ apiKey: undefined, mode: "oauth", source: "profile" }),
        manifestModelDefaults: profileDefaults,
      });
      assert(result && "provider" in result);
      const levels = result.provider.models.map(({ compat }) => {
        expect(Reflect.has(compat ?? {}, sourceSymbol)).toBe(false);
        return compat?.defaultThinkingLevel;
      });
      expect(levels).toStrictEqual(first ? [undefined, level] : [level, undefined]);
    },
  );

  it.each([
    { window: 256000, efforts: ["low", "medium", "high"] },
    { window: 576000, efforts: ["low", "medium", "high", "max"] },
  ])(
    "respects the subscription's Grok 5 Beta window ($window) and listed efforts",
    async ({ window, efforts }) => {
      mockXaiRuntimeOAuth();
      stubXaiModels({
        id: "grok-5-beta",
        api_backend: "responses",
        context_window: window,
        supports_reasoning_effort: true,
        reasoning_efforts: efforts,
      });
      const { result } = await runXaiCatalog();
      expect(result.models).toMatchObject([
        {
          id: "grok-5-beta",
          contextWindow: window,
          maxTokens: 128000,
          compat: { supportedReasoningEfforts: efforts },
        },
      ]);
      expect(result.models[0]?.compat).not.toHaveProperty("thinkingLevels");
    },
  );

  it.each([
    { row: {}, expected: ["low", "medium", "high"] },
    { row: { context_window: 256000, supports_reasoning_effort: false }, expected: [] },
    { row: { supports_reasoning_effort: true, reasoning_efforts: [] }, expected: [] },
    {
      row: { supports_reasoning_effort: true, reasoning_efforts: ["high", "max"] },
      expected: ["high"],
    },
    {
      row: { context_window: 576000, supports_reasoning_effort: true },
      expected: ["low", "medium", "high"],
    },
    {
      row: {
        context_window: 576000,
        supports_reasoning_effort: true,
        reasoning_efforts: ["medium", "max"],
      },
      expected: ["medium", "max"],
    },
  ])("bounds Grok 5 Beta OAuth efforts for $row", async ({ row, expected }) => {
    mockXaiRuntimeOAuth();
    stubXaiModels({ id: "grok-5-beta", api_backend: "responses", ...row });
    const { provider, result } = await runXaiCatalog();
    const model = result.models[0];
    assert(model);
    expect(model.contextWindow).toBe(row.context_window ?? 256000);
    const runtime = applyXaiRuntimeModelCompat(model);
    for (const { compat } of [model, runtime]) {
      expect(compat?.thinkingLevels).toBeUndefined();
      expect(compat?.supportedReasoningEfforts).toEqual(expected);
      expect(compat?.supportsReasoningEffort).toBe(expected.length > 0);
      const profile = provider.resolveThinkingProfile?.({
        provider: "xai",
        modelId: model.id,
        reasoning: model.reasoning,
        compat,
      });
      expect(profile?.levels.map(({ id }) => id)).toEqual(expected.length ? expected : ["off"]);
    }
    expect(runtime.thinkingLevelMap.max === "max").toBe(expected.includes("max"));
  });

  it("lets a known subscription model's listed efforts replace its bundled profile", async () => {
    mockXaiRuntimeOAuth();
    stubXaiModels({
      id: "grok-4.7",
      api_backend: "responses",
      supports_reasoning_effort: true,
      reasoning_efforts: ["low", "high", "xhigh"],
    });
    const { result } = await runXaiCatalog();
    const compat = result.models.find((entry) => entry.id === "grok-4.7")?.compat;
    expect(compat).toMatchObject({ supportedReasoningEfforts: ["low", "high", "xhigh"] });
    expect(compat).not.toHaveProperty("thinkingLevels");
    expect(compat).not.toHaveProperty("defaultThinkingLevel");
  });

  it("uses the Grok OAuth proxy catalog for xAI OAuth discovery", async () => {
    mockXaiRuntimeOAuth();
    const fetchMock = stubXaiModels(
      { id: "grok-composer-2.5-fast", api_backend: "responses" },
      { id: "grok-build", api_backend: "responses" },
      { id: "grok-imagine-image", api_backend: "image" },
      {
        id: "grok-fixture-fast",
        api_backend: "responses",
        supports_reasoning_effort: true,
        reasoning_efforts: ["xhigh", "high", "medium", "low"].map((value) =>
          value === "high" ? { id: value, value, default: true } : { id: value, value },
        ),
      },
    );
    const { provider, result } = await runXaiCatalog();

    expect(result).toMatchObject({ baseUrl: "https://cli-chat-proxy.grok.com/v1", auth: "oauth" });
    expect(result.apiKey).toBeUndefined();
    expect(result.models.map(({ id, reasoning }) => ({ id, reasoning }))).toEqual([
      { id: "grok-composer-2.5-fast", reasoning: true },
      { id: "grok-build", reasoning: true },
      { id: "grok-fixture-fast", reasoning: true },
    ]);
    const model = result.models.find((entry) => entry.id === "grok-fixture-fast");
    expect(
      provider.resolveThinkingProfile?.({
        provider: "xai",
        modelId: "grok-fixture-fast",
        reasoning: model?.reasoning,
        compat: model?.compat,
      }),
    ).toEqual({
      levels: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      defaultLevel: "high",
    });
    const composer = result.models[0];
    assert(composer, "expected OAuth Composer model");
    const normalizedComposer = provider.normalizeResolvedModel?.({
      provider: "xai",
      modelId: composer.id,
      model: { ...composer, provider: "xai" },
    } as never);
    assert(normalizedComposer, "expected normalized OAuth Composer model");
    assert(provider.wrapStreamFn, "expected xAI stream wrapper");
    const { payload } = captureXaiRequest(normalizedComposer as never, {
      wrap: provider.wrapStreamFn,
    });
    expect(payload).not.toHaveProperty("reasoning");
    expect(payload.include).toEqual(["reasoning.encrypted_content"]);
    expect(payload.tool_stream).toBe(true);
    expect(payload).toHaveProperty("tools.0.function.strict", true);
    expect(providerAuthRuntimeMocks.resolveApiKeyForProvider).toHaveBeenCalledWith({
      provider: "xai",
      cfg: { models: {} },
      agentDir: "/agent",
      workspaceDir: "/workspace",
      profileId: "xai-profile",
      lockedProfile: true,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cli-chat-proxy.grok.com/v1/models");
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(
      "Bearer xai-oauth-token",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports OAuth discovery failure without retrying with an API key", async () => {
    mockXaiRuntimeOAuth();
    const fetchMock = stubXaiFetch(() => new Response("temporarily unavailable", { status: 503 }));
    const resolveProviderApiKey = vi.fn(() => ({ apiKey: "alternate-key" }));
    const result = await registeredProvider.catalog?.run({
      ...catalogContext({ apiKey: undefined, mode: "none", source: "none" }),
      resolveProviderApiKey,
    });

    expect(result).toEqual({
      providers: {},
      outcomes: [{ provider: "xai", profileId: "xai-profile", status: "unavailable" }],
    });
    expect(resolveProviderApiKey).not.toHaveBeenCalled();
    expect(
      fetchMock.mock.calls.every(([url]) =>
        (url instanceof Request ? url.url : url.toString()).startsWith(
          "https://cli-chat-proxy.grok.com/",
        ),
      ),
    ).toBe(true);
  });

  it("uses fallback API-key credentials consistently for xAI live discovery", async () => {
    const fetchMock = stubXaiModels({ id: "grok-4.3" });
    const { result } = await runXaiCatalog({ auth: "none" });

    expect(result.apiKey).toBe("env-xai-key");
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(
      "Bearer env-xai-key",
    );
  });

  it.each([
    [403, "The caller does not have permission to execute the specified operation", "billing"],
    [429, "Some resource has been exhausted", "billing"],
    [429, "Some resource has been exhausted", "rate_limit"],
    [400, "Client specified an invalid argument", undefined],
  ])("classifies Grok error %s / %s as %s", (status, code, expected) => {
    const error =
      expected === "billing"
        ? "Your team has either used all available credits or reached its monthly spending limit."
        : expected === "rate_limit"
          ? "Rate limit exceeded"
          : "Incorrect API key provided: xa***en.";
    expect(
      registeredProvider.classifyFailoverReason?.({
        errorMessage: `${status} ${JSON.stringify({ code, error })}`,
      }),
    ).toBe(expected);
  });

  it("forwards exact caller cancellation through the registered lazy X search factory", async () => {
    const factory = billedToolFactory("x_search");
    const tool = factory(xaiToolContext("x_search", "xai", true));
    assert(tool && !Array.isArray(tool), "Expected one registered lazy X search tool");
    expect(tool.resultContentSource).toBe("network");
    const controller = new AbortController();
    const reason = new Error("operator cancelled lazy X search");
    let transportSignal: AbortSignal | undefined;
    const mockFetch = vi.fn(
      async (_url: unknown, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          transportSignal = init?.signal ?? undefined;
          transportSignal?.addEventListener("abort", () => reject(reason), {
            once: true,
          });
          queueMicrotask(() => controller.abort(reason));
        }),
    );
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      tool.execute("lazy-xai-cancel", { query: "registered lazy cancellation" }, controller.signal),
    ).rejects.toBe(reason);

    expect(transportSignal?.reason).toBe(reason);
  });

  describe.each(["code_execution", "x_search"] as const)("%s exposure", (toolName) => {
    it.each([
      ["explicitly disabled", "xai", true, false, false, undefined],
      ["non-xAI default", "openai", true, false, undefined, undefined],
      ["non-xAI explicit consent", "openai", true, true, true, undefined],
      ["missing provider", undefined, true, false, true, undefined],
      ["missing auth", "xai", false, false, undefined, undefined],
      ["runtime disable overrides source", "xai", true, false, true, false],
      ["runtime consent overrides source", "openai", true, true, false, true],
    ])("%s", (_label, provider, hasAuth, expected, enabled, runtimeEnabled) => {
      const factory = billedToolFactory(toolName);
      const tool = factory({
        ...xaiToolContext(toolName, provider, enabled, hasAuth),
        ...(runtimeEnabled === undefined
          ? {}
          : {
              runtimeConfig: createXaiBilledToolConfig(toolName, runtimeEnabled),
            }),
      });

      expect(tool).toEqual(expected ? expect.objectContaining({ name: toolName }) : null);
      if (expected) {
        const next = factory(xaiToolContext(toolName, "xai", true));
        assert(tool && next && !Array.isArray(tool) && !Array.isArray(next));
        expect(next.parameters).toBe(tool.parameters);
        expect(next.execute).not.toBe(tool.execute);
      }
    });
  });

  describe("Grok OAuth subscription exposure", () => {
    it.each([
      ["x_search on a non-xAI model", "x_search", "anthropic", undefined, true],
      ["x_search explicitly disabled", "x_search", "anthropic", false, false],
      ["x_search without an active provider", "x_search", undefined, undefined, false],
      [
        "code_execution keeps cross-provider opt-in",
        "code_execution",
        "anthropic",
        undefined,
        false,
      ],
    ] as const)("%s", (_label, toolName, provider, enabled, expected) => {
      const tool = billedToolFactory(toolName)(
        xaiToolContext(toolName, provider, enabled, true, "oauth"),
      );
      expect(tool).toEqual(expected ? expect.objectContaining({ name: toolName }) : null);
    });

    function subscriptionContext(oauthToken: string | undefined) {
      return {
        config: createXaiBilledToolConfig("x_search"),
        activeModel: { provider: "anthropic" },
        hasAuthForProvider: (id: string, query?: XaiTestAuthQuery) =>
          id === "xai" && (query?.credentialType !== "oauth" || oauthToken !== undefined),
        resolveApiKeyForProvider: async (id: string, query?: XaiTestAuthQuery) =>
          id !== "xai" ? undefined : query?.credentialType === "oauth" ? oauthToken : "xai-paid",
      };
    }

    it("searches with the OAuth credential instead of a paid key on a non-xAI model", async () => {
      const fetchMock = stubXaiFetch(() =>
        Response.json({
          output: [
            { type: "message", content: [{ type: "output_text", text: "subscription result" }] },
          ],
          citations: ["https://x.com/openclaw/status/1"],
        }),
      );
      const tool = billedToolFactory("x_search")(subscriptionContext("xai-oauth-token"));
      assert(tool && !Array.isArray(tool), "Expected the subscription X search tool");

      const result = await tool.execute("oauth-x-search", { query: "openclaw" });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      const target = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      expect(target).toBe("https://api.x.ai/v1/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer xai-oauth-token");
      expect(JSON.stringify(result)).toContain("subscription result");
    });

    it("never falls back to a paid key when the OAuth credential cannot resolve", async () => {
      const fetchMock = stubXaiFetch(() => Response.json({}));
      const context = subscriptionContext("xai-oauth-token");
      const tool = billedToolFactory("x_search")(context);
      assert(tool && !Array.isArray(tool), "Expected the subscription X search tool");
      context.resolveApiKeyForProvider = async (id, query) =>
        id === "xai" && query?.credentialType !== "oauth" ? "xai-paid" : undefined;

      const result = await tool.execute("oauth-x-search-expired", { query: "openclaw" });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).toContain("missing_xai_api_key");
    });
  });

  it("declares setup auto-enable reasons for plugin-owned tool config", () => {
    const probe = registerXaiAutoEnableProbe();

    for (const name of ["x_search", "code_execution"] as const) {
      expect(probe({ config: createXaiBilledToolConfig(name, true), env: {} })).toBe(
        "xai tool configured",
      );
    }
    expect(probe({ config: {}, env: {} })).toBeNull();
  });

  function resolveModel(modelId: string, api = "openai-responses", baseUrl = apiUrl) {
    return registeredProvider.resolveDynamicModel?.({
      provider: "xai",
      modelId,
      modelRegistry: { find: () => null } as never,
      providerConfig: { api, baseUrl },
    } as never);
  }

  it.each([
    { baseUrl: apiUrl, window: 576000, efforts: ["low", "medium", "high", "max"] },
    { baseUrl: proxyUrl, window: 256000, efforts: ["low", "medium", "high"] },
    { baseUrl: `${proxyUrl}/`, window: 256000, efforts: ["low", "medium", "high"] },
  ])(
    "uses route defaults on a Grok 5 Beta registry miss at $baseUrl",
    ({ baseUrl, window, efforts }) => {
      const model = resolveModel("xai/GROK-5-BETA", "openai-responses", baseUrl);
      expect(model).toMatchObject({
        id: "grok-5-beta",
        baseUrl,
        contextWindow: window,
        maxTokens: 128000,
        compat: { supportedReasoningEfforts: efforts },
      });
    },
  );

  it.each(["api_key", "oauth", "token", "none"] as const)(
    "never advertises Grok 5 Beta in the %s starter catalog",
    async (mode) => {
      const result = await registeredProvider.staticCatalog?.run(
        catalogContext(
          { apiKey: undefined, mode, source: "profile" },
          { models: { providers: { xai: { baseUrl: proxyUrl, models: [] } } } },
        ),
      );
      assert(result && "provider" in result);
      expect(result.provider.models.map(({ id }) => id)).not.toContain("grok-5-beta");
    },
  );

  it.each(["api_key", "token"] as const)("rechecks %s beta access on rediscovery", async (mode) => {
    const ctx = catalogContext(
      {
        mode,
        source: "profile",
        profileId: "xai:one",
        apiKey: "fixture",
        discoveryApiKey: "fixture",
      },
      {
        models: {
          providers: { xai: { baseUrl: mode === "token" ? proxyUrl : apiUrl, models: [] } },
        },
      },
    );
    const fetch = stubXaiModels({ id: "grok-4.7" });
    fetch.mockResolvedValueOnce(Response.json({ data: [{ id: "grok-5-beta" }] }));
    for (const [id, contextWindow] of [
      ["grok-5-beta", mode === "token" ? 256000 : 576000],
      ["grok-4.7", 500000],
    ] as const) {
      const result = await registeredProvider.catalog?.run(ctx);
      assert(result && "provider" in result);
      expect(result.provider.models).toMatchObject([{ id, contextWindow }]);
      expect(result.outcomes?.[0]?.listingValidUntil !== undefined).toBe(id === "grok-5-beta");
      expect(result.outcomes).toMatchObject([
        { provider: "xai", status: "ready", profileId: "xai:one", listedModelIds: [id] },
      ]);
    }
  });

  it("registers model resolution with normalized IDs and configured transport", () => {
    expect(resolveModel("xai/GROK-4.3", "openai-completions")).toMatchObject({
      id: "grok-4.3",
      provider: "xai",
      api: "openai-completions",
      baseUrl: apiUrl,
    });
  });

  it("resolves the beta's multimodal Responses limits and introductory rates", () => {
    expect(resolveModel("grok-5-beta")).toMatchObject({
      id: "grok-5-beta",
      api: "openai-responses",
      input: ["text", "image"],
      contextWindow: 576000,
      maxTokens: 128000,
      cost: {
        tieredPricing: [
          { range: [0, 256000], input: 1, output: 3, cacheRead: 0.1 },
          { range: [256000], input: 2, output: 6, cacheRead: 0.2 },
        ],
      },
      compat: { supportedReasoningEfforts: ["low", "medium", "high", "max"] },
    });
  });

  it("refuses the unsupported multi-agent endpoint ids", () => {
    expect(resolveModel("grok-4.20-multi-agent-experimental-beta-0304")).toBeUndefined();
  });

  it("marks modern Grok refs without accepting multi-agent ids", () => {
    const modern = (modelId: string) =>
      registeredProvider.isModernModelRef?.({ provider: "xai", modelId } as never);
    expect(["grok-5-beta", "grok-4.6", "grok-4.3"].map(modern)).toEqual([true, true, true]);
    expect(
      ["grok-4.20-multi-agent-experimental-beta-0304", "grok-3-mini-fast"].map(modern),
    ).toEqual([false, false]);
  });

  async function fetchUsage(payload: unknown, status = 200) {
    assert(registeredProvider.fetchUsageSnapshot, "xAI usage provider is registered");
    const snapshot = await registeredProvider.fetchUsageSnapshot({
      config: {},
      env: {},
      provider: "xai",
      token: "oauth-token",
      timeoutMs: 5000,
      fetchFn: createProviderUsageFetch(async (url, init) => {
        expect(url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
        expect(init?.headers).toMatchObject({
          Authorization: "Bearer oauth-token",
          Accept: "application/json",
          "x-grok-client-mode": "cli",
          "x-grok-client-version": "1.0.13",
        });
        return makeResponse(status, payload);
      }),
    });
    assert(snapshot, "xAI usage provider returns a snapshot");
    return snapshot;
  }

  const weekly = {
    type: "USAGE_PERIOD_TYPE_WEEKLY",
    start: "2026-09-21T12:01:29Z",
    end: "2026-09-28T12:01:29Z",
  };
  const omitted = { windows: [], summary: "Included usage omitted" };
  const monthlyEnd = "2026-09-30T00:00:00Z";

  describe("fetchXaiUsage", () => {
    it.each([
      [
        "explicit zero weekly usage",
        { creditUsagePercent: 0, currentPeriod: weekly, prepaidBalance: { val: "1250" } },
        { subscription_tier: "SuperGrok Heavy" },
        { windows: [{ label: "Weekly", usedPercent: 0, resetAt: Date.parse(weekly.end) }] },
        "SuperGrok Heavy",
        12.5,
      ],
      [
        "legacy monthly counters",
        { used: { val: 2500 }, monthly_limit: { val: 10000 }, billing_period_end: monthlyEnd },
        { subscriptionTier: "Premium+" },
        { windows: [{ label: "Monthly", usedPercent: 25, resetAt: Date.parse(monthlyEnd) }] },
        "Premium+",
        0,
      ],
      [
        "omitted weekly usage despite on-demand counters",
        {
          currentPeriod: weekly,
          onDemandCap: { val: 10000 },
          onDemandUsed: { val: 2500 },
          isUnifiedBillingUser: true,
          prepaidBalance: { val: 0 },
          billingPeriodStart: weekly.start,
          billingPeriodEnd: weekly.end,
        },
        {},
        omitted,
        "SuperGrok",
        0,
      ],
      [
        "omitted monthly usage",
        { currentPeriod: { ...weekly, type: "USAGE_PERIOD_TYPE_MONTHLY" } },
        {},
        omitted,
        "SuperGrok",
        0,
      ],
    ] as const)(
      "fetches billing with CLI headers and preserves %s",
      async (_name, config, tier, expected, plan, balance) => {
        await expect(fetchUsage({ ...tier, config })).resolves.toEqual({
          provider: "xai",
          displayName: "SuperGrok",
          billing: [{ type: "balance", label: "Prepaid balance", amount: balance, unit: "USD" }],
          plan,
          ...expected,
        });
      },
    );

    it("returns token-expired errors for billing auth failures", async () => {
      await expect(fetchUsage({ error: "expired" }, 401)).resolves.toEqual({
        provider: "xai",
        displayName: "xAI",
        windows: [],
        error: "Token expired",
      });
    });

    it.each([
      ["malformed JSON", "{not-json", "Malformed billing response"],
      ["missing config", {}, "Malformed billing response"],
      ["missing usage fields", { config: { prepaidBalance: { val: "100" } } }, "No usage data"],
      [
        "weekly period without bounds",
        { config: { currentPeriod: { type: weekly.type } } },
        "No usage data",
      ],
      [
        "unusable included-usage percent",
        { config: { creditUsagePercent: -1, currentPeriod: weekly } },
        "No usage data",
      ],
    ])("returns a stable error for %s", async (_name, payload, error) => {
      const result = await fetchUsage(payload);
      expect(result.error).toBe(error);
      expect(result.windows).toHaveLength(0);
    });
  });
});
