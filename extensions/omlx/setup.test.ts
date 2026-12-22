import type { ProviderAppGuidedSetupContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  createQueuedWizardPrompter,
  createNonExitingRuntimeEnv,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  applyProviderAuthConfigPatch,
  buildApiKeyCredential,
  ensureAuthProfileStoreAsync,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/provider-auth";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import type {
  ProviderAuthContext,
  ProviderAuthMethodNonInteractiveContext,
  ProviderCatalogContext,
} from "openclaw/plugin-sdk/provider-setup";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import {
  configureOmlxInteractive,
  configureOmlxNonInteractive,
  detectOmlx,
  detectOmlxAvailability,
  discoverOmlxProvider,
  prepareOmlx,
  validateOmlxNonInteractive,
} from "./setup.js";

const modelId = "mlx-community/Qwen3-4B-Instruct-4bit";
const localUrl = "http://127.0.0.1:8000/v1";
function configWithProvider(overrides: Partial<ModelProviderConfig>): OpenClawConfig {
  return { models: { providers: { omlx: { baseUrl: localUrl, models: [], ...overrides } } } };
}

const rows = [
  { id: "text-embedding-mini", model_type: "embedding", max_model_len: 512 },
  { id: modelId, model_type: "llm", max_model_len: 32_768 },
  { id: "custom-chat", model_type: "vlm", max_model_len: 8_192 },
  { id: "voice", model_type: "tts", max_model_len: 32_768 },
  { id: "unclassified", max_model_len: 32_768 },
] as const;

function fixture(data: unknown = rows, status = 200) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({ data }, { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function authorization(fetchMock: ReturnType<typeof fixture>) {
  return new Headers(fetchMock.mock.lastCall?.[1]?.headers).get("authorization");
}

function guidedContext(): ProviderAppGuidedSetupContext {
  return { config: {}, env: {} };
}

function catalogContext(): ProviderCatalogContext {
  return {
    ...guidedContext(),
    providerIds: ["omlx"],
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  };
}

function interactiveContext(key = "", baseUrl = `${localUrl}/`): ProviderAuthContext {
  const { prompter } = createQueuedWizardPrompter({
    textValues: [baseUrl, key],
    selectValues: [modelId],
  });
  return {
    ...guidedContext(),
    prompter,
    runtime: createNonExitingRuntimeEnv(),
    secretInputMode: "plaintext",
    allowSecretRefPrompt: false,
    isRemote: false,
    openUrl: async () => {},
    oauth: {
      createVpsAwareHandlers: () => {
        throw new Error("unused");
      },
    },
  };
}

function nonInteractiveContext(
  config: OpenClawConfig = {},
): ProviderAuthMethodNonInteractiveContext {
  return {
    authChoice: "omlx",
    config,
    baseConfig: config,
    opts: { customModelId: modelId },
    runtime: createNonExitingRuntimeEnv(),
    resolveApiKey: vi.fn(async () => null),
    toApiKeyCredential: vi.fn(() => {
      throw new Error("keyless setup must not store credentials");
    }),
  };
}

async function expectSetupFailure(expected: RegExp, config: OpenClawConfig = {}) {
  const interactive = { ...interactiveContext(), config };
  const failure = configureOmlxInteractive(interactive);
  await expect(failure).rejects.toThrow(expected);
  await expect(failure).rejects.not.toThrow(/private-fixture-detail/);
  const scripted = nonInteractiveContext(config);
  const error = vi.spyOn(scripted.runtime, "error");
  await expect(validateOmlxNonInteractive(scripted)).resolves.toBe(false);
  expect(error).toHaveBeenCalledWith(expect.stringMatching(expected));
  expect(error).not.toHaveBeenCalledWith(expect.stringContaining("private-fixture-detail"));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("oMLX setup through the inference catalog", () => {
  it.each([
    { name: "keyless sentinel", apiKey: "omlx-local", envKey: "old-endpoint-key", key: null },
    {
      name: "selected profile",
      apiKey: "omlx:selected",
      envKey: "old-endpoint-key",
      key: "selected-key",
    },
    { name: "literal key", apiKey: "literal-key", envKey: undefined, key: "literal-key" },
  ])("keeps the $name for setup and catalog discovery", async ({ apiKey, envKey, key }) => {
    const fetchMock = fixture();
    vi.stubEnv("OMLX_API_KEY", envKey);
    vi.stubEnv("OMLX_MISSING_KEY", undefined);
    await withOpenClawTestState({ label: "omlx-setup-profile" }, async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "omlx:unavailable": {
            type: "api_key",
            provider: "omlx",
            keyRef: { source: "env", provider: "default", id: "OMLX_MISSING_KEY" },
          },
          "omlx:selected": { type: "api_key", provider: "omlx", key: "selected-key" },
        },
      });
      const ctx = { env: { OMLX_API_KEY: envKey }, config: configWithProvider({ apiKey }) };
      await expect(detectOmlxAvailability(ctx)).resolves.toBe(true);
      await expect(
        discoverOmlxProvider({
          ...ctx,
          resolveProviderApiKey: () => ({
            apiKey: "OMLX_API_KEY",
            discoveryApiKey: "old-endpoint-key",
          }),
          resolveProviderAuth: () => {
            throw new Error("Unselected profile is unavailable");
          },
        }),
      ).resolves.toMatchObject({ provider: { apiKey } });
      expect(authorization(fetchMock)).toBe(key === null ? null : `Bearer ${key}`);
    });
  });

  it("saves a connection without pinning discovered limits unless discovery is disabled", async () => {
    const fetchMock = fixture();
    const ctx = guidedContext();
    await expect(detectOmlxAvailability(ctx)).resolves.toBe(true);
    await expect(detectOmlx(ctx)).resolves.toEqual({
      modelRef: `omlx/${modelId}`,
      detail: modelId,
    });
    const prepared = await prepareOmlx({ ...ctx, modelRef: `omlx/${modelId}` });
    expect(prepared).toMatchObject({
      profiles: [],
      defaultModel: `omlx/${modelId}`,
    });
    expect(prepared?.configPatch?.models?.providers?.omlx).toMatchObject({
      api: "openai-completions",
      apiKey: "omlx-local",
      baseUrl: localUrl,
      models: [],
    });
    const replace = await prepareOmlx({
      ...ctx,
      config: { models: { mode: "replace" } },
      modelRef: `omlx/${modelId}`,
    });
    expect(replace?.configPatch?.models?.providers?.omlx).toMatchObject({
      models: [
        { id: "custom-chat", contextWindow: 8_192 },
        { id: modelId, contextWindow: 32_768 },
        { id: "unclassified", contextWindow: 32_768 },
      ],
    });
    expect(fetchMock.mock.lastCall?.[0]).toBe(`${localUrl}/models`);
    expect(authorization(fetchMock)).toBeNull();
    await expect(prepareOmlx({ ...ctx, modelRef: "omlx/custom-chat" })).resolves.toBeNull();
    await expect(prepareOmlx({ ...ctx, modelRef: "omlx/missing" })).resolves.toBeNull();
  });

  it.each(["llm", "embedding"])(
    "qualifies a duplicate ID only by its chat window with %s first",
    async (first) => {
      const chat = { ...rows[1], max_model_len: 8_192, max_output_tokens: 2_048 };
      const embedding = { id: modelId, model_type: "embedding", max_model_len: 32_768 };
      fixture(first === "llm" ? [chat, embedding] : [embedding, chat]);
      const ctx = guidedContext();
      const modelRef = `omlx/${modelId}`;
      await expect(detectOmlx(ctx)).resolves.toBeNull();
      await expect(prepareOmlx({ ...ctx, modelRef })).resolves.toBeNull();

      const explicit = nonInteractiveContext({ models: { mode: "replace" } });
      const configured = await configureOmlxNonInteractive(explicit);
      expect(configured?.models?.providers?.omlx?.models).toMatchObject([
        { id: modelId, contextWindow: 8_192, maxTokens: 2_048 },
      ]);

      chat.max_model_len = 16_384;
      await expect(detectOmlx(ctx)).resolves.toEqual({ modelRef, detail: modelId });
      const capped = configWithProvider({
        models: [
          {
            id: modelId,
            name: modelId,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32768,
            maxTokens: 4096,
            contextTokens: 8_192,
          },
        ],
      });
      await expect(detectOmlx({ ...ctx, config: capped })).resolves.toBeNull();
      await expect(prepareOmlx({ ...ctx, modelRef })).resolves.toMatchObject({
        defaultModel: modelRef,
      });
    },
  );

  it.each([
    { data: [{ id: "unknown-context" }] },
    { data: [{ id: "text-embedding-mini", max_model_len: 32_768 }] },
  ])("does not auto-select unqualified model rows $data", async ({ data }) => {
    fixture(data);
    await expect(detectOmlxAvailability(guidedContext())).resolves.toBe(true);
    await expect(detectOmlx(guidedContext())).resolves.toBeNull();
  });

  it.each([401, 403, 404, 503])("reports HTTP %s only during explicit setup", async (status) => {
    fixture("private-fixture-detail", status);
    const rejected = status === 401 || status === 403;
    const expected = rejected
      ? new RegExp(`HTTP ${status}.*API key`, "i")
      : new RegExp(`HTTP ${status}.*base URL.*server health`, "i");
    await expect(detectOmlxAvailability(guidedContext())).resolves.toBe(false);
    await expect(
      prepareOmlx({ ...guidedContext(), modelRef: `omlx/${modelId}` }),
    ).resolves.toBeNull();
    await expectSetupFailure(expected);
    await expect(discoverOmlxProvider(catalogContext())).resolves.toMatchObject({
      providers: {},
      outcomes: [{ provider: "omlx", status: rejected ? "auth-rejected" : "unavailable" }],
    });
  });

  it.each([new Error("ECONNREFUSED"), new DOMException("timed out", "TimeoutError")])(
    "reports a failed connection and propagates caller cancellation",
    async (cause) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockRejectedValue(new Error("http://private-fixture-detail@localhost/v1", { cause })),
      );
      await expectSetupFailure(/reach.*Start oMLX.*base URL/i);
      await expect(detectOmlxAvailability(guidedContext())).resolves.toBe(false);
      await expect(
        detectOmlx({ ...guidedContext(), signal: AbortSignal.abort() }),
      ).rejects.toThrow();
    },
  );

  it("distinguishes a malformed response from a local configuration failure", async () => {
    const fetchMock = fixture("private-fixture-detail");
    await expectSetupFailure(/invalid model list.*\/v1/i);
    fetchMock.mockClear();
    vi.stubEnv("OMLX_MISSING_HEADER", undefined);
    await expectSetupFailure(
      /configuration.*credentials/i,
      configWithProvider({
        headers: {
          "private-fixture-detail": {
            source: "env",
            provider: "default",
            id: "OMLX_MISSING_HEADER",
          },
        },
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports all advertised IDs even when eligibility and field spellings differ", async () => {
    fixture([
      null,
      { model_name: " alternate ", model_type: "llm" },
      { modelName: "voice", model_type: "tts" },
      { model: "disabled", enabled: false },
      { id: "chosen", model: "other" },
    ]);
    await expect(discoverOmlxProvider(catalogContext())).resolves.toMatchObject({
      provider: { models: expect.arrayContaining([expect.objectContaining({ id: "alternate" })]) },
      outcomes: [
        {
          status: "ready",
          modelIdCatalog: { modelIds: ["alternate", "voice", "disabled", "chosen"] },
        },
      ],
    });
  });

  it("reports unavailable for a nonempty list without model IDs", async () => {
    fixture([null, {}, { id: " " }]);
    await expect(discoverOmlxProvider(catalogContext())).resolves.toMatchObject({
      outcomes: [{ status: "unavailable" }],
    });
  });

  it.each([{ models: [] }, { models: [rows[0], rows[3]] }])(
    "reports a successful listing with no chat models",
    async ({ models }) => {
      fixture(models);
      await expectSetupFailure(/responded.*no chat models.*load.*chat model/i);
      await expect(discoverOmlxProvider(catalogContext())).resolves.toMatchObject({
        outcomes: [
          { status: "ready", modelIdCatalog: { modelIds: models.map((model) => model.id) } },
        ],
      });
    },
  );

  it("honors a configured private-network denial during detection", async () => {
    const fetchMock = fixture();
    const ctx = guidedContext();
    ctx.config = configWithProvider({
      request: { allowPrivateNetwork: false },
    });
    await expect(detectOmlxAvailability(ctx)).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("makes catalog discovery opt-in", async () => {
    const fetchMock = fixture();
    const ctx = catalogContext();
    await expect(discoverOmlxProvider({ ...ctx, providerIds: undefined })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "interactive", credentialMode: "plaintext" },
    { mode: "noninteractive", credentialMode: "plaintext" },
    { mode: "interactive", credentialMode: "ref" },
    { mode: "noninteractive", credentialMode: "ref" },
  ] as const)(
    "retains the selected $credentialMode credential after initial $mode setup",
    async ({ mode, credentialMode }) => {
      const ambientKey = "ambient-setup-key";
      const selectedKey = "explicit-setup-key";
      const selectedRef = {
        source: "env",
        provider: "default",
        id: "OMLX_SELECTED_SETUP_KEY",
      } as const;
      vi.stubEnv("OMLX_API_KEY", ambientKey);
      vi.stubEnv(selectedRef.id, selectedKey);
      await withOpenClawTestState({ label: "omlx-initial-credential" }, async (state) => {
        const expectedCredential = {
          type: "api_key",
          provider: "omlx",
          ...(credentialMode === "ref" ? { keyRef: selectedRef } : { key: selectedKey }),
        } as const;
        const fetchMock = fixture();
        const agentId = "secondary";
        const agentDir = state.agentDir(agentId);
        const consumerAgentDir = credentialMode === "ref" ? state.agentDir("cold") : agentDir;
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "omlx:default": { type: "api_key", provider: "omlx", key: "other-agent-key" },
          },
        });
        let config: OpenClawConfig;
        if (mode === "interactive") {
          const ctx = interactiveContext(selectedKey);
          ctx.agentDir = agentDir;
          ctx.env = { OMLX_API_KEY: ambientKey, [selectedRef.id]: selectedKey };
          if (credentialMode === "ref") {
            ctx.secretInputMode = "ref";
            ctx.prompter = createQueuedWizardPrompter({
              textValues: [localUrl, selectedRef.id],
              selectValues: ["env", modelId],
            }).prompter;
          }
          ctx.prompter.confirm = vi.fn(async () => false);
          const result = await configureOmlxInteractive(ctx);
          await state.writeAuthProfiles(
            {
              version: 1,
              profiles: Object.fromEntries(
                result.profiles.map(({ profileId, credential }) => [profileId, credential]),
              ),
            },
            agentId,
          );
          config = applyProviderAuthConfigPatch({}, result.configPatch, result);
        } else {
          const ctx = nonInteractiveContext();
          ctx.agentDir = agentDir;
          ctx.opts.customApiKey = selectedKey;
          ctx.resolveApiKey = vi.fn(async () => ({ key: selectedKey, source: "flag" as const }));
          ctx.toApiKeyCredential = vi.fn<
            ProviderAuthMethodNonInteractiveContext["toApiKeyCredential"]
          >(({ provider, resolved }) =>
            buildApiKeyCredential(provider, credentialMode === "ref" ? selectedRef : resolved.key),
          );
          const configured = await configureOmlxNonInteractive(ctx);
          assert(configured, "Missing initial oMLX setup configuration");
          config = configured;
        }
        expect(authorization(fetchMock)).toBe(`Bearer ${selectedKey}`);
        const store = await ensureAuthProfileStoreAsync(agentDir);
        fetchMock.mockClear();
        await expect(
          discoverOmlxProvider({
            ...catalogContext(),
            config,
            agentDir: consumerAgentDir,
            env: { OMLX_API_KEY: ambientKey, [selectedRef.id]: selectedKey },
          }),
        ).resolves.toBeTruthy();
        expect(store.profiles["omlx:default"]).toEqual(expectedCredential);
        expect(config.models?.providers?.omlx?.apiKey).toEqual(
          credentialMode === "ref" ? selectedRef : "omlx:default",
        );
        expect(authorization(fetchMock)).toBe(`Bearer ${selectedKey}`);
        if (mode === "noninteractive" && credentialMode === "plaintext") {
          const repeated = nonInteractiveContext(config);
          repeated.agentDir = agentDir;
          await expect(validateOmlxNonInteractive(repeated)).resolves.toBe(true);
          const validationAuthorization = authorization(fetchMock);
          const next = await configureOmlxNonInteractive(repeated);
          expect(validationAuthorization).toBe(`Bearer ${selectedKey}`);
          expect(authorization(fetchMock)).toBe(`Bearer ${selectedKey}`);
          expect(next?.models?.providers?.omlx?.apiKey).toBe("omlx:default");
          expect(repeated.toApiKeyCredential).not.toHaveBeenCalled();
        }
      });
    },
  );

  it.each([
    { interactive: true, key: "replacement-key", custom: true, unavailable: false },
    { interactive: true, key: "", custom: false, unavailable: false },
    { interactive: false, key: "replacement-key", custom: true, unavailable: true },
    { interactive: false, key: "", custom: true, unavailable: false },
  ])("replaces saved authentication on same-endpoint setup %j", async (scenario) => {
    const fetchMock = fixture();
    const stale = scenario.unavailable
      ? { source: "env" as const, provider: "default", id: "OMLX_STALE_SETUP_KEY" }
      : "old-key";
    vi.stubEnv("OMLX_STALE_SETUP_KEY", undefined);
    const config = configWithProvider({
      apiKey: "old-key",
      headers: { Authorization: "Bearer old-key", "X-Deployment": "fixture" },
      request: {
        allowPrivateNetwork: true,
        headers: {
          ...(scenario.custom ? { "X-oMLX-Key": "old-key" } : {}),
          "X-Request": "fixture",
        },
        auth: scenario.custom
          ? { mode: "header" as const, headerName: "X-oMLX-Key", value: stale }
          : { mode: "authorization-bearer" as const, token: stale },
      },
    });
    const ctx = nonInteractiveContext(config);
    ctx.opts.customApiKey = scenario.key;
    ctx.resolveApiKey = vi.fn(async () => ({
      key: scenario.key || "old-key",
      source: "flag" as const,
    }));
    if (scenario.interactive) {
      const result = await configureOmlxInteractive({
        ...interactiveContext(scenario.key),
        config,
      });
      const provider = result.configPatch?.models?.providers?.omlx;
      expect(provider?.headers?.Authorization).toBeUndefined();
      expect(provider?.headers?.["X-Deployment"]).toBe("fixture");
      expect(provider?.request?.headers?.["X-oMLX-Key"]).toBeUndefined();
      expect(provider?.request?.headers?.["X-Request"]).toBe("fixture");
      expect(provider?.request?.auth).toBeUndefined();
      expect(provider?.request?.allowPrivateNetwork).toBe(true);
    } else {
      await expect(validateOmlxNonInteractive(ctx)).resolves.toBe(true);
      expect(ctx.toApiKeyCredential).not.toHaveBeenCalled();
    }
    const headers = new Headers(fetchMock.mock.lastCall?.[1]?.headers);
    expect(headers.get("authorization")).toBe(scenario.key ? `Bearer ${scenario.key}` : null);
    expect(headers.has("x-omlx-key")).toBe(false);
    expect(headers.get("x-deployment")).toBe("fixture");
    expect(headers.get("x-request")).toBe("fixture");
  });

  it.each([undefined, true])(
    "clears saved credentials on an endpoint switch with private-network policy %s",
    async (allowPrivateNetwork) => {
      const fetchMock = fixture();
      const baseUrl = allowPrivateNetwork ? localUrl : "https://omlx.example.test/v1";
      const ctx = interactiveContext("", baseUrl);
      ctx.config = {
        auth: { profiles: { "omlx:default": { provider: "omlx", mode: "api_key" } } },
        ...configWithProvider({
          baseUrl: "http://127.0.0.1:9000/v1",
          apiKey: "old-endpoint-key",
          auth: "api-key",
          authHeader: false,
          headers: { Authorization: "Bearer old-header-key" },
          request: {
            allowPrivateNetwork,
            auth: { mode: "header", headerName: "X-Old-Auth", value: "old-auth-key" },
            headers: { "X-Api-Key": "old-custom-key" },
            tls: { cert: "old-client-cert", key: "old-client-key" },
            proxy: {
              mode: "explicit-proxy",
              url: "http://proxy.example.test",
              tls: { passphrase: "old-proxy-passphrase" },
            },
          },
        }),
      };
      const result = await configureOmlxInteractive(ctx);
      expect(result).toMatchObject({ defaultModel: `omlx/${modelId}`, profiles: [] });
      expect(fetchMock.mock.lastCall?.[0]).toBe(`${baseUrl}/models`);
      const headers = new Headers(fetchMock.mock.lastCall?.[1]?.headers);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("x-api-key")).toBe(false);
      expect(headers.has("x-old-auth")).toBe(false);
      const provider = result.configPatch?.models?.providers?.omlx;
      expect(provider).toHaveProperty("auth", undefined);
      expect(provider).toHaveProperty("authHeader", undefined);
      expect(provider).toHaveProperty("headers", undefined);
      expect(provider).toHaveProperty("request");
      const clearedTransport = {
        auth: undefined,
        headers: undefined,
        proxy: undefined,
        tls: undefined,
      };
      expect(provider?.request).toStrictEqual(
        allowPrivateNetwork === undefined
          ? undefined
          : { allowPrivateNetwork, ...clearedTransport },
      );
      expect(provider?.apiKey).toBe("omlx-local");
    },
  );

  it.each([
    { model: "missing", data: rows },
    { model: "voice", data: rows },
    { model: "voice", data: [rows[3]] },
    { model: { unexpected: "value" }, data: rows },
  ])("rejects invalid model $model before persistence", async ({ model, data }) => {
    const fetchMock = fixture(data);
    const ctx = nonInteractiveContext();
    ctx.opts.customModelId = model;
    const error = vi.spyOn(ctx.runtime, "error");
    await expect(validateOmlxNonInteractive(ctx)).resolves.toBe(false);
    await expect(configureOmlxNonInteractive(ctx)).resolves.toBeNull();
    expect(ctx.toApiKeyCredential).not.toHaveBeenCalled();
    if (typeof model === "string") {
      const mismatch = expect.stringMatching(/requested.*available chat model.*GET \/v1\/models/i);
      expect(error.mock.calls).toEqual([[mismatch], [mismatch]]);
    } else {
      expect(error).toHaveBeenCalledWith(expect.stringContaining("requires --custom-model-id"));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(ctx.resolveApiKey).not.toHaveBeenCalled();
    }
  });

  it.each<[string | undefined, string]>([
    [undefined, localUrl],
    ["https://omlx.example.test/v1/", "https://omlx.example.test/v1"],
  ])("normalizes blank input with saved URL %s", async (saved, baseUrl) => {
    const fetchMock = fixture();
    const ctx = interactiveContext("", "");
    ctx.config = saved ? configWithProvider({ baseUrl: saved }) : {};
    const result = await configureOmlxInteractive(ctx);
    expect(vi.mocked(ctx.prompter.text).mock.calls[0]?.[0]).toMatchObject({
      initialValue: saved,
      placeholder: localUrl,
    });
    expect(fetchMock.mock.lastCall?.[0]).toBe(`${baseUrl}/models`);
    expect(result.configPatch?.models?.providers?.omlx?.baseUrl).toBe(baseUrl);
  });

  it("retains a private-network denial when setup changes the endpoint", async () => {
    const fetchMock = fixture();
    const ctx = interactiveContext();
    ctx.config = configWithProvider({
      baseUrl: "https://models.example.test/v1",
      request: { allowPrivateNetwork: false },
    });
    await expect(configureOmlxInteractive(ctx)).rejects.toThrow(/reach.*base URL/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("configures keyless noninteractive setup without creating a credential", async () => {
    fixture();
    const ctx = nonInteractiveContext();
    const config = await configureOmlxNonInteractive(ctx);
    expect(config?.models?.providers?.omlx?.apiKey).toBe("omlx-local");
    expect(config?.models?.providers?.omlx?.models).toEqual([]);
    expect(config?.agents?.defaults?.model).toMatchObject({ primary: `omlx/${modelId}` });
    expect(ctx.toApiKeyCredential).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "saves only the selected model's explicit image input (%s) and keeps it on rediscovery",
    async (customImageInput) => {
      fixture([...rows, { id: "custom-chat-text", model_type: "llm", max_model_len: 32_768 }]);
      const ctx = nonInteractiveContext();
      ctx.opts = { customModelId: "custom-chat", customImageInput };
      const config = await configureOmlxNonInteractive(ctx);
      assert(config);
      const input = customImageInput ? ["text", "image"] : ["text"];
      expect(config.models?.providers?.omlx?.models).toEqual([
        { id: "custom-chat", name: "custom-chat", input },
      ]);
      const discovered = await discoverOmlxProvider({ ...catalogContext(), config });
      assert(discovered && "provider" in discovered);
      expect(discovered.provider.models).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "custom-chat", input }),
          expect.objectContaining({ id: modelId, input: ["text"] }),
          expect.objectContaining({ id: "custom-chat-text", input: ["text"] }),
        ]),
      );
      const repeat = nonInteractiveContext(config);
      repeat.opts.customModelId = "custom-chat";
      const repeated = await configureOmlxNonInteractive(repeat);
      expect(repeated?.models?.providers?.omlx?.models).toEqual(
        config.models?.providers?.omlx?.models,
      );
    },
  );

  it.each([false, true])(
    "keeps only agreed sizes across equivalent catalog IDs (reversed: %s)",
    async (reverse) => {
      const common = { model_type: "llm", parameterCount: 500_000_000 };
      const listed = [
        { ...common, id: "served-chat", max_model_len: 8192 },
        { ...common, model_name: "served-chat", max_model_len: 32768 },
        { ...common, model: "conflict", max_model_len: 8192 },
        { ...common, id: "conflict", parameterCount: 70_000_000_000 },
        { ...common, modelName: "partial" },
        { id: "partial", model_type: "llm" },
      ];
      fixture(reverse ? listed.toReversed() : listed);
      const live = await discoverOmlxProvider(catalogContext());
      assert(live && "provider" in live);
      expect(live.provider.models).toHaveLength(3);
      const byId = new Map(live.provider.models.map((row) => [row.id, row]));
      expect(byId.get("served-chat")).toMatchObject({ parameterCount: 500_000_000 });
      expect(byId.get("conflict")).not.toHaveProperty("parameterCount");
      expect(byId.get("partial")).not.toHaveProperty("parameterCount");
    },
  );

  it("keeps live sizes available to discovery but out of guided and CLI replace config", async () => {
    fixture([
      { id: modelId, model_type: "llm", max_model_len: 32_768, parameterCount: 4_000_000_000 },
    ]);
    const config: OpenClawConfig = { models: { mode: "replace" } };
    const live = await discoverOmlxProvider(catalogContext());
    assert(live && "provider" in live);
    expect(live.provider.models).toMatchObject([{ id: modelId, parameterCount: 4_000_000_000 }]);
    const guided = await prepareOmlx({ ...guidedContext(), config, modelRef: `omlx/${modelId}` });
    const cli = await configureOmlxNonInteractive(nonInteractiveContext(config));
    for (const result of [guided?.configPatch, cli]) {
      const models = result?.models?.providers?.omlx?.models;
      expect(models).toMatchObject([{ id: modelId, contextWindow: 32_768 }]);
      expect(models?.[0]).not.toHaveProperty("parameterCount");
    }
  });

  it("changes only input on an authored row and preserves other models", async () => {
    fixture();
    const ctx = nonInteractiveContext({ models: { mode: "replace" } });
    ctx.opts = { customModelId: "custom-chat", customImageInput: true };
    const config = await configureOmlxNonInteractive(ctx);
    assert(config?.models?.providers?.omlx);
    const models = config.models.providers.omlx.models;
    expect(models.find(({ id }) => id === "custom-chat")?.input).toEqual(["text", "image"]);
    const selected = models.find(({ id }) => id === "custom-chat");
    assert(selected);
    selected.name = "My local model";
    selected.contextWindow = 4096;
    const reset = nonInteractiveContext(config);
    reset.opts = { customModelId: "custom-chat", customImageInput: false };
    const result = await configureOmlxNonInteractive(reset);
    expect(result?.models?.providers?.omlx?.models).toEqual(
      models.map((model) =>
        model.id === "custom-chat" ? Object.assign({}, model, { input: ["text"] }) : model,
      ),
    );
    expect(selected.input).toEqual(["text", "image"]);
  });

  it.each([
    { apiKey: "existing-fixture-key", custom: false, authorization: "Bearer existing-fixture-key" },
    { apiKey: "omlx-local", custom: false, authorization: null },
    { apiKey: undefined, custom: true, authorization: null },
  ])("keeps saved auth when the noninteractive key flag is omitted %j", async (scenario) => {
    const fetchMock = fixture();
    vi.stubEnv("OMLX_API_KEY", "ambient-key");
    const ctx = nonInteractiveContext();
    ctx.resolveApiKey = vi.fn(async () => ({ key: "ambient-key", source: "env" as const }));
    ctx.config = configWithProvider({
      apiKey: scenario.apiKey,
      request: scenario.custom
        ? { auth: { mode: "header", headerName: "X-oMLX-Key", value: "saved-header-key" } }
        : undefined,
    });
    await expect(validateOmlxNonInteractive(ctx)).resolves.toBe(true);
    const headers = new Headers(fetchMock.mock.lastCall?.[1]?.headers);
    expect(headers.get("authorization")).toBe(scenario.authorization);
    expect(headers.get("x-omlx-key")).toBe(scenario.custom ? "saved-header-key" : null);
    const result = await configureOmlxNonInteractive(ctx);
    if (scenario.apiKey !== undefined) {
      expect(result?.models?.providers?.omlx?.apiKey).toBe(scenario.apiKey);
    }
    expect(ctx.toApiKeyCredential).not.toHaveBeenCalled();
  });

  it("requires explicit image metadata rather than inferring vision support from model_type vlm", async () => {
    fixture([
      { id: "vlm-without-modalities", model_type: "vlm", max_model_len: 32_768 },
      {
        id: "vlm-with-modalities",
        model_type: "vlm",
        input_modalities: ["text", "image"],
        max_model_len: 32_768,
      },
      {
        id: "vlm-text-only-modalities",
        model_type: "vlm",
        input_modalities: ["text"],
        max_model_len: 32_768,
      },
      {
        id: "vlm-disabled-image",
        model_type: "vlm",
        capabilities: { image_input: { supported: false } },
        max_model_len: 32_768,
      },
      {
        id: "llm-with-vision-capability",
        model_type: "llm",
        capabilities: { vision: true },
        max_model_len: 32_768,
      },
      { id: "plain-llm", model_type: "llm", max_model_len: 32_768 },
    ]);
    const discovered = await discoverOmlxProvider(catalogContext());
    assert(discovered && "provider" in discovered);
    const byId = new Map(discovered.provider.models.map((row) => [row.id, row]));
    expect(byId.get("vlm-without-modalities")?.input).toEqual(["text"]);
    expect(byId.get("vlm-with-modalities")?.input).toEqual(["text", "image"]);
    expect(byId.get("vlm-text-only-modalities")?.input).toEqual(["text"]);
    expect(byId.get("vlm-disabled-image")?.input).toEqual(["text"]);
    expect(byId.get("llm-with-vision-capability")?.input).toEqual(["text", "image"]);
    expect(byId.get("plain-llm")?.input).toEqual(["text"]);
  });

  it("detects oMLX decision models with a safe text-only default unless image support is established", async () => {
    fixture([
      ...rows,
      { id: "clef-flash-4bit", model_type: "decision", max_model_len: 262_144 },
      {
        id: "d1-omni-2b",
        model_type: "decision",
        input_modalities: ["text", "image"],
        max_model_len: 128_000,
      },
      {
        id: "dual-chat-decision",
        model_type: "vlm",
        input_modalities: ["text", "image"],
        endpoints: ["/v1/chat/completions", "/v1/decisions"],
        max_model_len: 32_768,
      },
    ]);
    const discovered = await discoverOmlxProvider(catalogContext());
    assert(discovered && "provider" in discovered);
    const byId = new Map(discovered.provider.models.map((row) => [row.id, row]));

    expect(byId.get("clef-flash-4bit")).toMatchObject({
      id: "clef-flash-4bit",
      input: ["text"],
      inference: {
        chat: false,
        decision: {
          protocol: "openai-decisions",
          input: ["text"],
          reasoning: { modes: ["auto"] },
          questions: {
            boolean: { probabilities: "boolean", abstention: false },
            choice: {
              probabilities: "categorical",
              abstention: false,
              minOptions: 2,
              maxOptions: 255,
            },
            score: {
              probabilities: "categorical",
              abstention: false,
              minOptions: 2,
              maxOptions: 10,
            },
          },
          confidence: "provider-specific",
          limits: { maxQuestions: 200 },
        },
      },
    });
    expect(byId.get("clef-flash-4bit")?.inference?.decision?.limits?.image).toBeUndefined();
    expect(byId.get("d1-omni-2b")).toMatchObject({
      id: "d1-omni-2b",
      input: ["text", "image"],
      inference: {
        chat: false,
        decision: {
          protocol: "openai-decisions",
          input: ["text", "image"],
          limits: {
            maxQuestions: 200,
            image: {
              maxBytes: 4_194_304,
              mimeTypes: ["image/png", "image/jpeg", "image/webp"],
              remoteUrls: false,
            },
          },
        },
      },
    });
    expect(byId.get("dual-chat-decision")).toMatchObject({
      input: ["text", "image"],
      inference: {
        chat: true,
        decision: { protocol: "openai-decisions", input: ["text", "image"] },
      },
    });
    expect(byId.get("text-embedding-mini")?.inference?.decision).toBeUndefined();
    expect(byId.get(modelId)?.inference?.decision).toBeUndefined();

    // An authored image override enables image decisions for an unannotated decision model.
    const configuredImage = configWithProvider({
      models: [
        {
          id: "clef-flash-4bit",
          name: "clef-flash-4bit",
          input: ["text", "image"],
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 262_144,
          maxTokens: 4_096,
        },
      ],
    });
    const authored = await discoverOmlxProvider({ ...catalogContext(), config: configuredImage });
    assert(authored && "provider" in authored);
    expect(
      authored.provider.models.find((row) => row.id === "clef-flash-4bit")?.inference?.decision,
    ).toMatchObject({
      input: ["text", "image"],
      limits: { maxQuestions: 200, image: { remoteUrls: false } },
    });

    // Dedicated decision models must not be accepted as chat setup models.
    const ctx = nonInteractiveContext();
    ctx.opts.customModelId = "clef-flash-4bit";
    await expect(validateOmlxNonInteractive(ctx)).resolves.toBe(false);
  });
});
