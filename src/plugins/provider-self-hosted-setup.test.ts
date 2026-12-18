import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelTrackedResponse } from "../../test/helpers/provider-http.js";
import { buildCatalogModel as expectedModel } from "../plugin-sdk/provider-catalog.test-support.js";
import { discoverOpenAICompatibleLocalModels } from "./provider-self-hosted-discovery.js";
import { configureOpenAICompatibleSelfHostedProviderNonInteractive } from "./provider-self-hosted-setup.js";
import type { ProviderAuthMethodNonInteractiveContext } from "./types.js";

const { fetchWithSsrFGuardMock, upsertAuthProfileWithLockOrThrow, loggerWarnMock } = vi.hoisted(
  () => ({
    fetchWithSsrFGuardMock: vi.fn(),
    upsertAuthProfileWithLockOrThrow: vi.fn(async () => undefined),
    loggerWarnMock: vi.fn(),
  }),
);

vi.mock("../infra/net/fetch-guard.js", () => ({
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

vi.mock("../agents/auth-profiles/upsert-with-lock.js", () => ({
  upsertAuthProfileWithLockOrThrow,
}));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: loggerWarnMock }),
}));

beforeEach(() => vi.clearAllMocks());

const SELF_HOSTED_DISCOVERY_JSON_MAX_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

function createUnboundedJsonStream() {
  const state = { cancelCount: 0, bytesPulled: 0 };
  const chunk = new Uint8Array(CHUNK_BYTES).fill(0x20);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.bytesPulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelCount += 1;
    },
  });
  return { body, state };
}

function createContext(
  overrides: {
    providerId?: string;
    baseUrl?: string;
    apiKey?: string;
    modelId?: string;
  } = {},
): ProviderAuthMethodNonInteractiveContext {
  const params = { providerId: "vllm", modelId: "Qwen/Qwen3-32B", ...overrides };
  const resolved = {
    key: params.apiKey ?? "self-hosted-test-key",
    source: "flag" as const,
  };
  return {
    authChoice: params.providerId,
    config: { agents: { defaults: {} } },
    baseConfig: { agents: { defaults: {} } },
    opts: {
      customBaseUrl: params.baseUrl,
      customApiKey: params.apiKey,
      customModelId: params.modelId,
    },
    runtime: { error: vi.fn(), exit: vi.fn(), log: vi.fn() } as never,
    agentDir: "/tmp/openclaw-self-hosted-test-agent",
    resolveApiKey: vi.fn<ProviderAuthMethodNonInteractiveContext["resolveApiKey"]>(
      async () => resolved,
    ),
    toApiKeyCredential: vi.fn<ProviderAuthMethodNonInteractiveContext["toApiKeyCredential"]>(
      ({ provider, resolved: apiKeyResult }) => ({
        type: "api_key",
        provider,
        key: apiKeyResult.key,
      }),
    ),
  };
}

function refuseCredential(ctx: ProviderAuthMethodNonInteractiveContext, message: string) {
  vi.mocked(ctx.toApiKeyCredential).mockImplementationOnce(() => {
    ctx.runtime.error(message);
    ctx.runtime.exit(1);
    return null;
  });
}

function expectNoCredentialWrites(ctx: ProviderAuthMethodNonInteractiveContext) {
  expect(ctx.toApiKeyCredential).not.toHaveBeenCalled();
  expect(upsertAuthProfileWithLockOrThrow).not.toHaveBeenCalled();
  expect(ctx.runtime.error).not.toHaveBeenCalled();
  expect(ctx.runtime.exit).not.toHaveBeenCalled();
}

function readPrimaryModel(config: Awaited<ReturnType<typeof configureSelfHostedTestProvider>>) {
  const model = config?.agents?.defaults?.model;
  return model && typeof model === "object" ? model.primary : undefined;
}

async function configureSelfHostedTestProvider(params: {
  ctx: ProviderAuthMethodNonInteractiveContext;
  providerId?: string;
  providerLabel?: string;
  envVar?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}) {
  return await configureOpenAICompatibleSelfHostedProviderNonInteractive({
    ctx: params.ctx,
    providerId: params.providerId ?? "vllm",
    providerLabel: params.providerLabel ?? "vLLM",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    defaultApiKeyEnvVar: params.envVar ?? "VLLM_API_KEY",
    modelPlaceholder: "Qwen/Qwen3-32B",
    reasoning: params.reasoning,
    contextWindow: params.contextWindow,
    maxTokens: params.maxTokens,
  });
}

function queueResponse(response: Response, finalUrl: string) {
  const release = vi.fn(async () => undefined);
  fetchWithSsrFGuardMock.mockResolvedValueOnce({ response, finalUrl, release });
  return release;
}

function queueJsonResponse(body: unknown, finalUrl: string) {
  return queueResponse(new Response(JSON.stringify(body), { status: 200 }), finalUrl);
}

const vllmUrl = "http://127.0.0.1:8000/v1";
const llamaUrl = "http://127.0.0.1:8080/v1";
const vllm = { providerId: "vllm", providerLabel: "vLLM", envVar: "VLLM_API_KEY" };
const sglang = { providerId: "sglang", providerLabel: "SGLang", envVar: "SGLANG_API_KEY" };
const lmstudio = { providerId: "lmstudio", providerLabel: "LM Studio", envVar: "LM_API_TOKEN" };
function queueCatalog(data: unknown[], baseUrl = vllmUrl) {
  return queueJsonResponse({ data }, `${baseUrl}/models`);
}
function queueProps(body: unknown, query = "") {
  return queueJsonResponse(body, `http://127.0.0.1:8080/props${query}`);
}
function expectRequest(index: number, url: string, headers?: Record<string, string>) {
  expect(fetchWithSsrFGuardMock).toHaveBeenNthCalledWith(
    index,
    expect.objectContaining({
      url,
      init: { headers },
      policy: { allowedOrigins: [new URL(url).origin] },
      timeoutMs: index === 1 ? 5000 : 2500,
    }),
  );
}
function expectReleased(...releases: ReturnType<typeof vi.fn>[]) {
  for (const release of releases) {
    expect(release).toHaveBeenCalledOnce();
  }
}

function discoverModels(
  label: string,
  baseUrl: string,
  options: Omit<
    Parameters<typeof discoverOpenAICompatibleLocalModels>[0],
    "label" | "baseUrl" | "env"
  > = {},
) {
  return discoverOpenAICompatibleLocalModels({ baseUrl, label, env: {}, ...options });
}

describe("discoverOpenAICompatibleLocalModels", () => {
  it("retains valid models when a provider catalog contains malformed entries", async () => {
    const release = queueJsonResponse(
      {
        data: [
          { id: "valid-a", meta: { n_ctx_train: 32_768 } },
          null,
          7,
          "invalid",
          [],
          { id: "valid-b", context_length: 65_536, context_window: 32_768, context_size: 16_384 },
        ],
      },
      "http://127.0.0.1:8000/v1/models",
    );

    const models = await discoverModels("vLLM", "http://127.0.0.1:8000/v1", {
      discoverRuntimeContext: false,
    });

    expect(models).toMatchObject([
      { id: "valid-a", contextWindow: 32_768 },
      { id: "valid-b", contextWindow: 65_536 },
    ]);
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    ["non-array catalog", JSON.stringify({ data: {} })],
    ["malformed JSON", "not valid json {"],
    [
      "invalid UTF-8",
      new Uint8Array([
        ...new TextEncoder().encode('{"data":[{"id":"qwen3-'),
        0xff,
        ...new TextEncoder().encode('"}]}'),
      ]),
    ],
  ] as const)("warns and rejects %s", async (_kind, body) => {
    const release = queueResponse(new Response(body), `${llamaUrl}/models`);
    await expect(discoverModels("local llama.cpp", llamaUrl)).resolves.toEqual([]);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("local llama.cpp discovery: malformed JSON response"),
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("uses guarded fetch pinned to the configured self-hosted provider", async () => {
    const propsResponse = cancelTrackedResponse({ status: 404 });
    const release = queueCatalog([{ id: "Qwen/Qwen3-32B" }]);
    const propsRelease = queueResponse(propsResponse.response, "http://127.0.0.1:8000/props");

    const models = await discoverModels("vLLM", "http://127.0.0.1:8000/v1/", {
      apiKey: "self-hosted-test-key",
    });

    expect(models).toEqual([
      expectedModel("Qwen/Qwen3-32B", { maxTokens: 32_768, reasoning: true }),
    ]);
    expectRequest(1, "http://127.0.0.1:8000/v1/models", {
      Authorization: "Bearer self-hosted-test-key",
    });
    expectRequest(2, "http://127.0.0.1:8000/props", {
      Authorization: "Bearer self-hosted-test-key",
    });
    expectReleased(release, propsRelease);
    expect(propsResponse.wasCanceled()).toBe(true);
  });

  it("cancels model discovery error bodies before falling back", async () => {
    const response = cancelTrackedResponse({ status: 503, statusText: "Service Unavailable" });
    const release = queueResponse(response.response, "http://127.0.0.1:8000/v1/models");

    const models = await discoverModels("vLLM", "http://127.0.0.1:8000/v1/", {
      apiKey: "self-hosted-test-key",
    });

    expect(models).toEqual([]);
    expect(release).toHaveBeenCalledOnce();
    expect(response.wasCanceled()).toBe(true);
  });

  it.each([
    ["nested", { default_generation_settings: { n_ctx: 65_536 } }],
    ["top-level compatibility", { n_ctx: 65_536 }],
  ])("uses llama.cpp %s /props n_ctx as the runtime context cap", async (_kind, props) => {
    const modelsRelease = queueCatalog(
      [{ id: "qwen3.6-mxfp4-moe", meta: { n_ctx_train: 262_144 } }],
      llamaUrl,
    );
    const propsRelease = queueProps(props);

    const models = await discoverModels("llama.cpp", "http://127.0.0.1:8080/v1");

    expect(models).toEqual([
      expectedModel("qwen3.6-mxfp4-moe", {
        contextWindow: 262_144,
        contextTokens: 65_536,
        maxTokens: 32_768,
      }),
    ]);
    expectRequest(2, "http://127.0.0.1:8080/props");
    expectReleased(modelsRelease, propsRelease);
  });

  it("scopes llama.cpp /props runtime caps to each discovered model without autoloading", async () => {
    const modelsRelease = queueCatalog(
      [
        { id: "qwen/router-a", meta: { n_ctx_train: 262_144 } },
        { id: "qwen/router-b", meta: { n_ctx_train: 131_072 } },
      ],
      llamaUrl,
    );
    const firstPropsRelease = queueProps(
      { default_generation_settings: { n_ctx: 65_536 } },
      "?model=qwen%2Frouter-a&autoload=false",
    );
    const secondPropsRelease = queueProps(
      { default_generation_settings: { n_ctx: 32_768 } },
      "?model=qwen%2Frouter-b&autoload=false",
    );

    const models = await discoverModels("llama.cpp", "http://127.0.0.1:8080/v1");

    expect(models).toEqual([
      expectedModel("qwen/router-a", {
        contextWindow: 262_144,
        contextTokens: 65_536,
        maxTokens: 32_768,
      }),
      expectedModel("qwen/router-b", {
        contextWindow: 131_072,
        contextTokens: 32_768,
        maxTokens: 16_384,
      }),
    ]);
    expectRequest(2, "http://127.0.0.1:8080/props?model=qwen%2Frouter-a&autoload=false");
    expectRequest(3, "http://127.0.0.1:8080/props?model=qwen%2Frouter-b&autoload=false");
    expectReleased(modelsRelease, firstPropsRelease, secondPropsRelease);
  });

  it("preserves explicit configured context windows ahead of llama.cpp /props", async () => {
    const release = queueCatalog(
      [{ id: "qwen3.6-mxfp4-moe", meta: { n_ctx_train: 262_144 } }],
      llamaUrl,
    );

    const models = await discoverModels("llama.cpp", "http://127.0.0.1:8080/v1", {
      contextWindow: 65_536,
    });

    expect(models).toEqual([
      expectedModel("qwen3.6-mxfp4-moe", { contextWindow: 65_536, maxTokens: 32_768 }),
    ]);
    expect(models[0]).not.toHaveProperty("contextTokens");
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["models", "props"] as const)(
    "bounds an unbounded /%s discovery stream",
    async (endpoint) => {
      const oversized = createUnboundedJsonStream();
      const releases =
        endpoint === "props" ? [queueCatalog([{ id: "qwen3.6-mxfp4-moe" }], llamaUrl)] : [];
      releases.push(
        queueResponse(
          new Response(oversized.body),
          endpoint === "props" ? "http://127.0.0.1:8080/props" : `${vllmUrl}/models`,
        ),
      );
      const models = await discoverModels(
        endpoint === "props" ? "llama.cpp" : "vLLM",
        endpoint === "props" ? llamaUrl : vllmUrl,
      );
      expect(models).toEqual(
        endpoint === "props" ? [expectedModel("qwen3.6-mxfp4-moe", { maxTokens: 32_768 })] : [],
      );
      expect(oversized.state.cancelCount).toBe(1);
      expect(oversized.state.bytesPulled).toBeLessThanOrEqual(
        SELF_HOSTED_DISCOVERY_JSON_MAX_BYTES + 2 * CHUNK_BYTES,
      );
      expectReleased(...releases);
    },
  );
});

describe("configureOpenAICompatibleSelfHostedProviderNonInteractive", () => {
  it.each([vllm, sglang])(
    "honors restrictions on first $providerLabel setup without wildcard discovery",
    async (provider) => {
      const modelId = "mistralai/NemoChonk-Flash-422B-A24B-Preview";
      const ctx = createContext({ providerId: provider.providerId, modelId });
      const release = queueCatalog([
        { id: modelId, input_modalities: ["text"], reasoning: false, max_model_len: 24576 },
      ]);
      const cfg = await configureSelfHostedTestProvider({ ctx, ...provider });
      const row = cfg?.models?.providers?.[provider.providerId]?.models[0];
      expect(row).toMatchObject({
        id: modelId,
        input: ["text"],
        reasoning: false,
        contextWindow: 24576,
      });
      expect(row?.compat?.thinkingLevels).toBeUndefined();
      expectReleased(release);
    },
  );

  it.each([vllm, sglang])(
    "keeps $providerLabel setup and discovery reasoning capabilities aligned",
    async (provider) => {
      const expected = [
        { id: "deepseek-v4-flash", reasoning: true },
        { id: "nemotron-3-super", reasoning: true },
        { id: "Qwen/Qwen2.5-7B-Instruct", reasoning: false },
        { id: "nvidia/nemotron-3-8b-chat-4k-sft", reasoning: false },
        { id: "DeepSeek-V4-Flash", reasoning: true },
        { id: "DeepSeek-R1", reasoning: true },
        { id: "qwen3:32b", reasoning: true },
        { id: "gpt-oss:20b", reasoning: true },
        { id: "local-reasoner", reasoning: false },
        { id: "local-thinking", reasoning: false },
        { id: "deepseek-chat", reasoning: false },
        { id: "plain-chat", reasoning: false },
      ];
      const configured = [];
      for (const { id } of expected) {
        const ctx = createContext({ providerId: provider.providerId, modelId: id });
        const cfg = await configureSelfHostedTestProvider({ ctx, ...provider });
        const model = cfg?.models?.providers?.[provider.providerId]?.models[0];
        configured.push({ id: model?.id, reasoning: model?.reasoning });
      }
      expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
      queueCatalog(expected.map(({ id }) => ({ id })));
      const discovered = await discoverModels(provider.providerLabel, vllmUrl, {
        discoverRuntimeContext: false,
      });
      expect(discovered.map(({ id, reasoning }) => ({ id, reasoning }))).toEqual(expected);
      expect(configured).toEqual(expected);
    },
  );

  it.each([
    { modelId: "deepseek-v4-flash", reasoning: false },
    { modelId: "Qwen/Qwen2.5-7B-Instruct", reasoning: true },
  ])("honors explicit reasoning=$reasoning for $modelId", async ({ modelId, reasoning }) => {
    const cfg = await configureSelfHostedTestProvider({
      ctx: createContext({ modelId }),
      reasoning,
    });
    expect(cfg?.models?.providers?.vllm?.models[0]?.reasoning).toBe(reasoning);
  });

  it.each([
    { modelId: "deepseek-v4-flash", saved: false, expected: false },
    { modelId: "plain-chat", saved: true, expected: true },
    { modelId: "deepseek-v4-flash", saved: false, override: true, expected: true },
    { modelId: "deepseek-v4-flash", saved: false, otherServer: true, expected: true },
  ])("reconfigures $modelId with saved reasoning=$saved: %j", async (row) => {
    const ctx = createContext({ modelId: row.modelId });
    ctx.config.models = {
      providers: {
        vllm: {
          baseUrl: vllmUrl + "/",
          models: [
            expectedModel(row.modelId, {
              reasoning: row.saved,
              ...(row.otherServer ? { baseUrl: "http://127.0.0.1:9000/v1" } : {}),
            }),
          ],
        },
      },
    };
    const cfg = await configureSelfHostedTestProvider({ ctx, reasoning: row.override });
    expect(cfg?.models?.providers?.vllm?.models[0]?.reasoning).toBe(row.expected);
  });

  it("stops setup when the auth profile cannot be persisted", async () => {
    const ctx = createContext();
    const configBefore = structuredClone(ctx.config);
    const failure = new Error("Auth profile store is unavailable.");
    upsertAuthProfileWithLockOrThrow.mockRejectedValueOnce(failure);

    await expect(configureSelfHostedTestProvider({ ctx })).rejects.toBe(failure);
    expect(ctx.config).toEqual(configBefore);
    expect(ctx.runtime.log).not.toHaveBeenCalled();
  });

  it.each([vllm, sglang])(
    "configures first-time $providerLabel defaults and auth profile",
    async (provider) => {
      const params = {
        ...provider,
        baseUrl: "http://127.0.0.1:8100/v1/",
        apiKey: "vllm-test-key",
        modelId: "Qwen/Qwen3-8B",
      };
      const ctx = createContext(params);

      const cfg = await configureSelfHostedTestProvider({ ctx, ...params });

      const profileId = `${params.providerId}:default`;
      expect(cfg?.auth?.profiles?.[profileId]).toEqual({
        provider: params.providerId,
        mode: "api_key",
      });
      expect(cfg?.models?.providers?.[params.providerId]).toEqual({
        baseUrl: params.baseUrl.replace(/\/+$/, ""),
        api: "openai-completions",
        apiKey: params.envVar,
        models: [expectedModel(params.modelId, { maxTokens: 32_768 })],
      });
      expect(readPrimaryModel(cfg)).toBe(`${params.providerId}/${params.modelId}`);
      expect(upsertAuthProfileWithLockOrThrow).toHaveBeenCalledWith({
        profileId,
        agentDir: ctx.agentDir,
        credential: {
          type: "api_key",
          provider: params.providerId,
          key: params.apiKey,
        },
      });
    },
  );

  it.each([vllm, sglang])(
    "keeps saved $providerLabel limits, other models, and provider settings",
    async (provider) => {
      const ctx = createContext({ providerId: provider.providerId, modelId: "served-model" });
      const other = expectedModel("other-model", { contextWindow: 65_536, maxTokens: 2048 });
      const saved = expectedModel("served-model", {
        name: "My local model",
        input: ["text", "image"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 8192,
        params: { temperature: 0.4 },
      });
      const existing = {
        baseUrl: vllmUrl,
        api: "openai-completions" as const,
        apiKey: "old-key",
        maxTokens: 4096,
        timeoutSeconds: 1234,
        headers: { "X-Test-Header": "saved" },
        models: [other, saved],
      };
      ctx.config.models = { providers: { [provider.providerId]: existing } };

      const cfg = await configureSelfHostedTestProvider({ ctx, ...provider });

      expect(cfg?.models?.providers?.[provider.providerId]).toEqual({
        ...existing,
        apiKey: provider.envVar,
      });
    },
  );

  it("starts the new endpoint with its own catalog and keeps other providers unchanged", async () => {
    const ctx = createContext({ modelId: "served-model", baseUrl: llamaUrl });
    const other = { baseUrl: "https://unrelated.example.invalid/v1", models: [] };
    ctx.config.models = {
      providers: {
        other,
        vllm: {
          baseUrl: vllmUrl,
          timeoutSeconds: 456,
          models: [expectedModel("old-only"), expectedModel("served-model", { maxTokens: 1024 })],
        },
      },
    };

    const cfg = await configureSelfHostedTestProvider({ ctx });

    expect(cfg?.models?.providers).toEqual({
      other,
      vllm: {
        baseUrl: llamaUrl,
        api: "openai-completions",
        apiKey: "VLLM_API_KEY",
        models: [expectedModel("served-model", { contextWindow: 128_000, maxTokens: 32_768 })],
      },
    });
  });

  it.each([
    { contextWindow: 65_536, maxTokens: 2048, expectedContext: 65_536, expectedMax: 2048 },
    { contextWindow: 65_536, expectedContext: 65_536, expectedMax: 8192 },
    { maxTokens: 2048, expectedContext: 200_000, expectedMax: 2048 },
  ])("uses explicit limits before saved limits independently: %j", async (limits) => {
    const ctx = createContext({ modelId: "served-model" });
    ctx.config.models = {
      providers: {
        vllm: {
          baseUrl: vllmUrl,
          models: [expectedModel("served-model", { contextWindow: 200_000, maxTokens: 8192 })],
        },
      },
    };

    const cfg = await configureSelfHostedTestProvider({ ctx, ...limits });

    expect(cfg?.models?.providers?.vllm?.models).toEqual([
      expectedModel("served-model", {
        contextWindow: limits.expectedContext,
        maxTokens: limits.expectedMax,
      }),
    ]);
  });

  it.each([vllm, sglang])(
    "adds a new $providerLabel model with defaults without removing saved rows",
    async (provider) => {
      const ctx = createContext({ providerId: provider.providerId, modelId: "new-model" });
      const saved = expectedModel("saved-model", { contextWindow: 200_000, maxTokens: 8192 });
      ctx.config.models = {
        providers: {
          [provider.providerId]: {
            baseUrl: vllmUrl,
            maxTokens: 4096,
            timeoutSeconds: 1234,
            models: [saved],
          },
        },
      };

      const cfg = await configureSelfHostedTestProvider({ ctx, ...provider });

      expect(cfg?.models?.providers?.[provider.providerId]).toEqual({
        baseUrl: vllmUrl,
        api: "openai-completions",
        apiKey: provider.envVar,
        maxTokens: 4096,
        timeoutSeconds: 1234,
        models: [saved, expectedModel("new-model", { contextWindow: 128_000, maxTokens: 32_768 })],
      });
    },
  );

  it("reuses an existing provider auth profile in ref mode", async () => {
    const params = vllm;
    const modelId = "Qwen/Qwen3-32B";
    const profileSecret = "fixture-existing-self-hosted-profile-secret";
    const selectedProfileId = `${params.providerId}:owner@example.com`;
    const backupProfileId = `${params.providerId}:backup`;
    const ctx = createContext({ providerId: params.providerId, modelId });
    ctx.opts.secretInputMode = "ref";
    const existingAuth = {
      profiles: {
        [selectedProfileId]: {
          provider: params.providerId,
          mode: "api_key" as const,
          email: "owner@example.com",
          displayName: "Operator Account",
        },
        [backupProfileId]: { provider: params.providerId, mode: "api_key" as const },
      },
      order: { [params.providerId]: [selectedProfileId, backupProfileId] },
    };
    ctx.config = { ...ctx.config, auth: existingAuth };
    vi.mocked(ctx.resolveApiKey).mockResolvedValueOnce({
      key: profileSecret,
      source: "profile",
    });
    refuseCredential(ctx, "Cannot encode an existing profile as a SecretRef.");

    const cfg = await configureSelfHostedTestProvider({ ctx, ...params });

    expect(cfg?.auth).toEqual(existingAuth);
    expect(cfg?.auth?.profiles?.[`${params.providerId}:default`]).toBeUndefined();
    expect(readPrimaryModel(cfg)).toBe(`${params.providerId}/${modelId}`);
    expect(JSON.stringify(cfg)).not.toContain(profileSecret);
    expectNoCredentialWrites(ctx);
  });

  it.each([
    { ...lmstudio, marker: "custom-local" },
    { ...lmstudio, marker: "lmstudio-local" },
  ])("keeps the $providerLabel non-secret marker keyless in ref mode", async (params) => {
    const modelId = "Qwen/Qwen3-32B";
    const ctx = createContext({ providerId: params.providerId, modelId });
    ctx.opts.secretInputMode = "ref";
    vi.mocked(ctx.resolveApiKey).mockResolvedValueOnce({ key: params.marker, source: "flag" });
    refuseCredential(ctx, "A synthetic non-secret marker must not become an auth credential.");

    const cfg = await configureSelfHostedTestProvider({ ctx, ...params });

    expect(readPrimaryModel(cfg)).toBe(`${params.providerId}/${modelId}`);
    expect(cfg?.auth?.profiles?.[`${params.providerId}:default`]).toBeUndefined();
    expectNoCredentialWrites(ctx);
  });

  it.each([
    { ...vllm, key: "custom-local" },
    { ...vllm, key: "lmstudio-local" },
    { ...lmstudio, key: "ollama-local" },
    { ...lmstudio, key: "oauth:lmstudio" },
    { ...lmstudio, key: "secretref-env:LM_API_TOKEN" },
    { ...vllm, key: "fixture-genuine-self-hosted-secret" },
    { ...vllm, key: "OPENAI_API_KEY" },
  ])(
    "rejects unowned marker or genuine flag value $key for $providerLabel in ref mode",
    async ({ key, ...params }) => {
      const ctx = createContext({ providerId: params.providerId, modelId: "Qwen/Qwen3-32B" });
      ctx.opts.secretInputMode = "ref";
      vi.mocked(ctx.resolveApiKey).mockResolvedValueOnce({ key, source: "flag" });
      refuseCredential(ctx, "SecretRef mode requires an explicit environment variable.");

      const cfg = await configureSelfHostedTestProvider({ ctx, ...params });

      expect(cfg).toBeNull();
      expect(ctx.toApiKeyCredential).toHaveBeenCalledOnce();
      expect(upsertAuthProfileWithLockOrThrow).not.toHaveBeenCalled();
      expect(ctx.runtime.error).toHaveBeenCalledOnce();
      expect(ctx.runtime.exit).toHaveBeenCalledWith(1);
    },
  );

  it("does not treat another provider's marker as keyless in plaintext mode", async () => {
    const ctx = createContext();
    ctx.opts.secretInputMode = "plaintext";
    vi.mocked(ctx.resolveApiKey).mockResolvedValueOnce({ key: "lmstudio-local", source: "flag" });

    const cfg = await configureSelfHostedTestProvider({ ctx });

    expect(ctx.toApiKeyCredential).toHaveBeenCalledOnce();
    expect(upsertAuthProfileWithLockOrThrow).toHaveBeenCalledWith({
      profileId: "vllm:default",
      agentDir: ctx.agentDir,
      credential: { type: "api_key", provider: "vllm", key: "lmstudio-local" },
    });
    expect(cfg?.auth?.profiles?.["vllm:default"]).toEqual({
      provider: "vllm",
      mode: "api_key",
    });
  });

  it("preserves an environment SecretRef when persisting a new auth profile", async () => {
    const ctx = createContext();
    ctx.opts.secretInputMode = "ref";
    vi.mocked(ctx.resolveApiKey).mockResolvedValueOnce({
      key: "fixture-existing-environment-secret",
      source: "env",
      envVarName: "VLLM_API_KEY",
    });
    const credential = {
      type: "api_key" as const,
      provider: "vllm",
      keyRef: { source: "env" as const, provider: "default", id: "VLLM_API_KEY" },
    };
    vi.mocked(ctx.toApiKeyCredential).mockReturnValueOnce(credential);

    const cfg = await configureSelfHostedTestProvider({ ctx });

    expect(upsertAuthProfileWithLockOrThrow).toHaveBeenCalledWith({
      profileId: "vllm:default",
      agentDir: ctx.agentDir,
      credential,
    });
    expect(JSON.stringify(cfg)).not.toContain("fixture-existing-environment-secret");
  });

  it("does not write an auth profile when no usable credential is available", async () => {
    const ctx = createContext();
    vi.mocked(ctx.resolveApiKey).mockResolvedValueOnce(null);

    const cfg = await configureSelfHostedTestProvider({ ctx });

    expect(cfg).toBeNull();
    expect(ctx.toApiKeyCredential).not.toHaveBeenCalled();
    expect(upsertAuthProfileWithLockOrThrow).not.toHaveBeenCalled();
  });

  it("exits without touching auth when custom model id is missing", async () => {
    const ctx = createContext({
      modelId: undefined,
      apiKey: "vllm-test-key",
    });

    const cfg = await configureSelfHostedTestProvider({ ctx });

    expect(cfg).toBeNull();
    expect(ctx.runtime.error).toHaveBeenCalledWith(expect.stringContaining("--custom-model-id"));
    expect(ctx.runtime.exit).toHaveBeenCalledWith(1);
    expect(ctx.resolveApiKey).not.toHaveBeenCalled();
    expect(upsertAuthProfileWithLockOrThrow).not.toHaveBeenCalled();
  });
});
