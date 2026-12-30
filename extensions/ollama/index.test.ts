import { expectDefined } from "@openclaw/normalization-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ProviderAuthMethod, ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createModelProviderConfig } from "../test-support/model-provider-config.test-support.js";
import plugin from "./index.js";
import { createModel, dynamicContext } from "./model.test-support.js";
import { OLLAMA_DEFAULT_API_KEY } from "./src/discovery-shared.js";
import { buildOllamaModelDefinition } from "./src/provider-models.js";

const localBaseUrl = "http://127.0.0.1:11434";
const cloudBaseUrl = "https://ollama.com";

const setupMock = vi.hoisted(() =>
  vi.fn(async () => ({
    defaultModel: "ollama/qwen-tool",
    config: ollamaConfig({
      baseUrl: localBaseUrl,
      api: "ollama",
      apiKey: "ollama-local",
      models: [{ id: "qwen-tool", name: "qwen-tool" }],
    }),
  })),
);
const pullMock = vi.hoisted(() => vi.fn(async () => {}));
const nonInteractiveMock = vi.hoisted(() => vi.fn());
const guardedFetchMock = vi.hoisted(() => vi.fn());
const modelsMock = vi.hoisted(() => vi.fn());
const loadedMock = vi.hoisted(() => vi.fn());
const discoveryMock = vi.hoisted(() => vi.fn());
const showMock = vi.hoisted(() => vi.fn());
const secretMock = vi.hoisted(() => vi.fn());
const streamMock = vi.hoisted(() =>
  vi.fn((_params: { model: unknown; providerBaseUrl?: string }) => (() => ({})) as never),
);

vi.mock("./src/provider-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/provider-models.js")>()),
  buildOllamaProvider: discoveryMock,
  fetchOllamaModels: modelsMock,
  fetchLoadedOllamaModelNames: loadedMock,
  queryOllamaModelShowInfo: showMock,
}));

vi.mock("openclaw/plugin-sdk/secret-input-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/secret-input-runtime")>();
  return {
    ...actual,
    resolveConfiguredSecretInputString: secretMock.mockImplementation(
      actual.resolveConfiguredSecretInputString,
    ),
  };
});

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: guardedFetchMock,
}));

vi.mock("./src/setup.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/setup.runtime.js")>()),
  configureOllamaNonInteractive: nonInteractiveMock,
  ensureOllamaModelPulled: pullMock,
  promptAndConfigureOllama: setupMock,
}));

vi.mock("./src/stream-registration.js", () => ({
  createLazyConfiguredOllamaStreamFn: streamMock,
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  for (const mock of [setupMock, pullMock, secretMock, streamMock]) {
    mock.mockClear();
  }
  guardedFetchMock.mockReset().mockResolvedValue({
    response: new Response(null, { status: 200 }),
    release: vi.fn(async () => {}),
  });
  nonInteractiveMock.mockReset();
  modelsMock.mockReset();
  loadedMock.mockReset().mockResolvedValue({
    reachable: true,
    models: ["qwen-tool", "qwen3.5:4b", "llama3.3:70b", "nomic-embed-text", "unknown-tools"],
  });
  discoveryMock.mockReset();
  showMock.mockReset().mockResolvedValue({
    contextWindow: 32_768,
    capabilities: ["completion", "tools"],
  });
});

function registerProvider(pluginConfig: Record<string, unknown> = {}) {
  return registerProviders(pluginConfig).find((provider) => provider.id === "ollama");
}

function registerProviders(pluginConfig: Record<string, unknown>, config: OpenClawConfig = {}) {
  const registerProviderMock = vi.fn();
  plugin.register(
    createTestPluginApi({
      id: "ollama",
      pluginConfig,
      config,
      runtime: createPluginRuntimeMock(),
      registerProvider: registerProviderMock,
    }),
  );
  return registerProviderMock.mock.calls.map((call) => call[0]);
}

function registerOllamaCloudProvider() {
  return registerProviders({}).find((provider) => provider.id === "ollama-cloud");
}

describe("Ollama unknown-model hints", () => {
  it("distinguishes local discovery from a cloud key", () => {
    const local = registerProvider();
    const cloud = registerOllamaCloudProvider();
    const context = {
      provider: "ollama",
      modelId: "typo",
      env: { OLLAMA_API_KEY: "ollama-local" },
    };
    expect(local.buildUnknownModelHint(context)).toBeUndefined();
    expect(
      local.buildUnknownModelHint({
        ...context,
        env: {},
        config: ollamaConfig({ baseUrl: "http://localhost:22434", api: "ollama" }),
      }),
    ).toBeUndefined();
    expect(
      local.buildUnknownModelHint({ ...context, config: ollamaConfig({ baseUrl: cloudBaseUrl }) }),
    ).toContain("If the server requires a key");
    const hosted = { ...context, provider: "ollama-cloud" };
    for (const env of [{}, context.env]) {
      const hint = cloud.buildUnknownModelHint({ ...hosted, env });
      expect(hint).toContain("Ollama Cloud requires an API key");
      expect(hint).toContain("models list --refresh --provider ollama-cloud");
    }
    expect(
      cloud.buildUnknownModelHint({ ...hosted, env: { OLLAMA_API_KEY: "fixture-cloud-key" } }),
    ).toBeUndefined();
  });
});

describe("Ollama keyless discovery hint", () => {
  it("keeps the environment value readable after log redaction", () => {
    const hint = registerProvider().buildUnknownModelHint({
      provider: "ollama",
      modelId: "typo",
      env: {},
    });
    expect(redactSensitiveText(hint ?? "")).toContain(
      "set the OLLAMA_API_KEY environment variable to ollama-local",
    );
  });
});

describe("ollama missing-model recovery", () => {
  const modelId = "qwen3:8b";
  const missingModel = (detail: string, status = 404) => ({
    provider: "ollama",
    modelId,
    status,
    errorMessage: `${status} ${JSON.stringify({ error: detail })}`,
  });

  it.each([
    "model 'qwen3:8b' not found",
    "model 'qwen3:8b' not found, try pulling it first",
    'model "qwen3:8b" not found',
    'model "qwen3:8b" not found, try pulling it first',
  ])("suggests pulling a missing model: %s", (detail) => {
    expect(registerProvider().formatUserFacingError?.(missingModel(detail))).toBe(
      'Ollama model "qwen3:8b" was not found. Run `ollama pull qwen3:8b` on the configured Ollama host. Choose another model in the OpenClaw app instead.',
    );
  });

  it.each(["Team Model", "-preview"])("does not print an ambiguous pull command for %s", (id) => {
    const copy = registerProvider().formatUserFacingError?.({
      ...missingModel("model not found"),
      modelId: id,
    });
    expect(copy).toContain("Pull the model on the configured Ollama host.");
    expect(copy).not.toContain("`ollama pull");
  });

  it.each([missingModel("route not found"), missingModel("model 'qwen3:8b' not found", 500)])(
    "leaves unrelated errors to core: $errorMessage",
    (error) => {
      expect(registerProvider().formatUserFacingError?.(error)).toBeUndefined();
    },
  );

  it.each([
    { provider: "ollama-cloud", baseUrl: undefined },
    { provider: "ollama", baseUrl: "https://ollama.com" },
    { provider: "ollama", baseUrl: "https://api.ollama.com/v1" },
  ])("does not suggest a pull on hosted $provider at $baseUrl", ({ provider, baseUrl }) => {
    const config = baseUrl ? ollamaConfig({ baseUrl, models: [] }) : {};
    const owner = registerProviders({}, config).find((entry) => entry.id === provider);
    expect(
      owner.formatUserFacingError?.({
        ...missingModel("model 'qwen3:8b' not found"),
        provider,
      }),
    ).toBeUndefined();
  });

  it("suggests pulling on a configured remote Ollama host", () => {
    const owner = registerProviders(
      {},
      ollamaConfig({ baseUrl: "http://gpu-box:11434", models: [] }),
    ).find((entry) => entry.id === "ollama");
    expect(owner.formatUserFacingError?.(missingModel("model 'qwen3:8b' not found"))).toContain(
      "Run `ollama pull qwen3:8b` on the configured Ollama host.",
    );
  });
});

describe("ollama compaction policy", () => {
  const localRoute = {
    provider: "ollama",
    id: "qwen3.5:4b",
    api: "ollama",
    baseUrl: localBaseUrl,
    expected: undefined,
  } as const;
  it.each([
    { ...localRoute, providerBaseUrl: cloudBaseUrl, output: undefined, reservation: 8_192 },
    {
      ...localRoute,
      providerBaseUrl: cloudBaseUrl,
      output: -1,
      reservation: { maxTokens: null, contextWindow: 7_000 },
    },
    {
      ...localRoute,
      baseUrl: cloudBaseUrl,
      providerBaseUrl: localBaseUrl,
      expected: "off",
      output: 3_000,
      reservation: 3_000,
    },
  ] as const)(
    "prepares compaction thinking and output for $provider/$id at $baseUrl ($api)",
    async ({ expected, ...route }) => {
      const provider = registerProviders({}).find((entry) => entry.id === route.provider);
      const model: ProviderRuntimeModel = {
        provider: route.provider,
        api: route.api,
        baseUrl: route.baseUrl,
        ...createModel(route.id, route.id, { reasoning: true, contextWindow: 32_768 }),
        params: {
          think: true,
          num_predict: route.output,
          num_ctx: route.output === -1 ? 7_000 : undefined,
        },
      };
      const config =
        "providerBaseUrl" in route
          ? createModelProviderConfig({
              [route.provider]: { baseUrl: route.providerBaseUrl, api: route.api, models: [] },
            })
          : {};
      const resolved =
        provider.normalizeResolvedModel?.({
          provider: route.provider,
          modelId: route.id,
          model,
          config,
        }) ?? model;
      expect(resolved.compactionThinkingDefault).toBe(expected);
      expect(await provider.resolveRequestOutputTokens?.(model, {})).toEqual(route.reservation);
      if (route.output === -1) {
        const structured = { ...model, params: { ...model.params, format: { type: "object" } } };
        expect(
          await provider.resolveRequestOutputTokens?.(structured, { maxTokens: 1_200 }),
        ).toEqual(route.reservation);
        expect(
          await provider.resolveRequestOutputTokens?.(structured, {
            maxTokens: 1_200,
            hasTools: true,
          }),
        ).toEqual({
          maxTokens: 1_200,
          contextWindow: 7_000,
          omitsResponseFormat: true,
        });
      }
      expect(resolved).toMatchObject(model);
      expect(model).not.toHaveProperty("compactionThinkingDefault");
    },
  );
});

function configuredRefs(ref: string) {
  return { agents: { defaults: { models: { [ref]: {} } } } };
}

function discoveryConfig(enabled: boolean) {
  return { plugins: { entries: { ollama: { config: { discovery: { enabled } } } } } };
}

function ollamaConfig<T extends object>(provider: T) {
  return { models: { providers: { ollama: provider } } };
}

function resetContext(
  opts: Record<string, unknown> = {},
): Parameters<NonNullable<ProviderAuthMethod["validateNonInteractive"]>>[0] {
  return {
    authChoice: "ollama",
    config: {},
    baseConfig: {},
    opts,
    runtime: {
      log: vi.fn(),
      error: vi.fn(),
      exit: vi.fn() as never,
    },
    resolveApiKey: vi.fn(async () => null),
  };
}

function mockDiscovery(models: Array<Record<string, unknown>>, baseUrl = localBaseUrl) {
  discoveryMock.mockResolvedValueOnce({ baseUrl, api: "ollama", models });
}

function mockShow(capabilities: string[], contextWindow = 1_048_576) {
  showMock.mockResolvedValueOnce({ contextWindow, capabilities });
}

function mockInstalledModels(models: Record<string, boolean | undefined>, parameterCount?: number) {
  modelsMock.mockResolvedValue({
    reachable: true,
    models: Object.keys(models).map((name) => ({ name })),
  });
  showMock.mockImplementation(async (_baseUrl: string, modelId: string) => ({
    contextWindow: 32_768,
    capabilities: models[modelId] ? ["completion", "tools"] : ["completion"],
    ...(parameterCount !== undefined ? { parameterCount } : {}),
  }));
}

async function runCatalog(
  provider: ReturnType<typeof registerProvider>,
  auth: { apiKey?: string; discoveryApiKey?: string; profileId?: string },
  config: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = {},
) {
  return await provider.catalog.run({ config, env, resolveProviderApiKey: () => auth });
}

async function augmentCatalog(
  provider: ReturnType<typeof registerProvider>,
  overrides: Record<string, unknown> = {},
) {
  return await provider.augmentModelCatalog?.({
    config: {},
    env: process.env,
    entries: [],
    ...overrides,
  } as never);
}

describe("ollama plugin", () => {
  it.each([
    {
      name: "rejects an unreachable Ollama endpoint before destructive reset",
      reachable: false,
      models: [],
      error:
        "Ollama could not be reached at http://ollama-host:11434.\nDownload it at https://ollama.com/download",
    },
    {
      name: "rejects a missing requested Ollama model even when another model is available",
      models: ["qwen2.5-coder:7b"],
      customModelId: "gemma4",
      error:
        "Ollama model gemma4 was not found at http://ollama-host:11434.\nAvailable models: qwen2.5-coder:7b",
    },
    {
      name: "recognizes the implicit latest tag without pulling during reset preflight",
      models: ["gemma4:latest"],
      customBaseUrl: "http://ollama-host:11434/",
      customModelId: "ollama/gemma4",
    },
    {
      name: "retains known embedding-only metadata when inspection is unavailable",
      models: ["embedding-model"],
      customModelId: "embedding-model",
      capabilities: ["embedding"],
      inspectionFailed: true,
      error: "Ollama model embedding-model only supports embeddings. Choose a chat model instead.",
    },
    {
      name: "rejects an inventory known to contain only embedding models before reset",
      models: ["embedding-model"],
      capabilities: ["embedding"],
      error: "Ollama model embedding-model does not support chat",
    },
    {
      name: "refuses to pull an unavailable local model during destructive-reset preflight",
      models: [],
      customModelId: "gemma4",
      error:
        "No Ollama models are available at http://ollama-host:11434.\nPull a model first, then re-run setup.",
    },
    {
      name: "preflights an authenticated and confirmed cloud model without pulling it",
      models: [],
      customModelId: "ollama/kimi-k2.5:cloud",
      cloud: "confirmed",
    },
    {
      name: "rejects an unauthenticated Ollama cloud model before destructive reset",
      models: [],
      customModelId: "kimi-k2.5:cloud",
      cloud: "unauthenticated",
      error: "Cloud models on this Ollama host need `ollama signin`.\nhttps://ollama.com/signin",
    },
    {
      name: "rejects a stale catalog-listed Ollama cloud model before destructive reset",
      models: ["kimi-k2.5:cloud"],
      customModelId: "kimi-k2.5:cloud",
      cloud: "unconfirmed",
      error:
        "Ollama model kimi-k2.5:cloud was not found at http://ollama-host:11434.\nAvailable models: kimi-k2.5:cloud",
    },
  ] as Array<{
    name: string;
    models: string[];
    reachable?: boolean;
    customBaseUrl?: string;
    customModelId?: string;
    capabilities?: string[];
    omitListedCapabilities?: boolean;
    inspectionFailed?: boolean;
    cloud?: "confirmed" | "unauthenticated" | "unconfirmed";
    error?: string;
  }>)("$name", async (testCase) => {
    const {
      models,
      reachable = true,
      customBaseUrl,
      customModelId,
      capabilities,
      omitListedCapabilities,
      inspectionFailed,
      cloud,
      error,
    } = testCase;
    modelsMock.mockResolvedValue({
      reachable,
      models: models.map((name) => ({
        name,
        capabilities: omitListedCapabilities ? undefined : capabilities,
      })),
    });
    if (capabilities) {
      showMock.mockResolvedValue({ capabilities });
    }
    if (inspectionFailed) {
      showMock.mockResolvedValue({ showInspectionFailed: true });
    }
    if (cloud === "unauthenticated") {
      guardedFetchMock.mockResolvedValue({
        response: new Response(JSON.stringify({ signin_url: "https://ollama.com/signin" }), {
          status: 401,
        }),
        release: vi.fn(async () => {}),
      });
    }
    if (cloud === "unconfirmed") {
      showMock.mockResolvedValue({});
    }
    const ctx = resetContext({
      customBaseUrl: customBaseUrl ?? "http://ollama-host:11434",
      ...(customModelId ? { customModelId } : {}),
    });
    const validate = registerProvider().auth[0].validateNonInteractive;
    if (error) {
      await expect(validate(ctx)).rejects.toThrow(error);
    } else {
      await expect(validate(ctx)).resolves.toBe(true);
    }
    if (customBaseUrl?.endsWith("/")) {
      expect(modelsMock).toHaveBeenCalledWith("http://ollama-host:11434");
    }
    if (cloud === "confirmed") {
      expect(guardedFetchMock).toHaveBeenCalledWith(
        expect.objectContaining({ url: "http://ollama-host:11434/api/me" }),
      );
      expect(showMock).toHaveBeenCalledWith("http://ollama-host:11434", "kimi-k2.5:cloud");
    }
    if (cloud === "unauthenticated") {
      expect(showMock).not.toHaveBeenCalled();
    }
    expect(ctx.runtime.error).not.toHaveBeenCalled();
    expect(ctx.runtime.exit).not.toHaveBeenCalled();
    expect(nonInteractiveMock).not.toHaveBeenCalled();
    expect(pullMock).not.toHaveBeenCalled();
  });

  it("rejects an ollama.com base URL before destructive reset", async () => {
    modelsMock.mockResolvedValue({ reachable: true, models: [{ name: "kimi-k3" }] });
    const ctx = resetContext({ customBaseUrl: "https://ollama.com", customModelId: "kimi-k3" });
    const validate = registerProvider().auth[0].validateNonInteractive;

    await expect(validate(ctx)).rejects.toThrow("--auth-choice ollama-cloud");
    expect(modelsMock).not.toHaveBeenCalled();
  });

  it.each([
    { api: "ollama", expected: "large-tools" },
    { api: "openai-completions", expected: "small-tools" },
  ] as const)(
    "keeps scoped fallback limits transport-specific for $api",
    async ({ api, expected }) => {
      const actual =
        await vi.importActual<typeof import("./src/setup.runtime.js")>("./src/setup.runtime.js");
      nonInteractiveMock.mockImplementation(actual.configureOllamaNonInteractive);
      mockInstalledModels({ "small-tools": true, "large-tools": true });
      guardedFetchMock.mockImplementation(async ({ url }: { url: string }) => ({
        response: new Response(
          url.endsWith("/api/pull")
            ? '{"error":"disk full"}\n'
            : JSON.stringify({
                capabilities: ["completion", "tools"],
                model_info: { "llama.context_length": 32_768 },
              }),
        ),
        release: vi.fn(async () => {}),
      }));
      const baseConfig: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          defaults: {
            models: {
              "OLLAMA/small-tools": { params: { num_ctx: 2_048 } },
              "ollama/small-tools": { params: { temperature: 0.2 } },
            },
          },
        },
      };
      const originalBaseConfig = structuredClone(baseConfig);
      const config: OpenClawConfig = {
        agents: { ownership: "explicit" },
        ...ollamaConfig({
          baseUrl: localBaseUrl,
          models: [{ ...buildOllamaModelDefinition("small-tools", 32_768), api }],
        }),
      };
      const ctx = resetContext({ customBaseUrl: localBaseUrl, customModelId: "missing-model" });
      const result: OpenClawConfig = await registerProvider().auth[0].runNonInteractive({
        ...ctx,
        config,
        baseConfig,
        toApiKeyCredential: vi.fn(() => null),
      });

      expect(result.agents?.defaults?.model).toEqual({ primary: `ollama/${expected}` });
      expect(baseConfig).toEqual(originalBaseConfig);
      expect(
        result.models?.providers?.ollama?.models.find(({ id }) => id === "small-tools"),
      ).toMatchObject({ api });
      expect(
        result.agents?.defaults?.models?.["ollama/small-tools"]?.params?.num_ctx,
      ).toBeUndefined();
    },
  );

  it("keeps signed-out Cloud rows filtered after automatic reset preparation", async () => {
    const actual =
      await vi.importActual<typeof import("./src/setup.runtime.js")>("./src/setup.runtime.js");
    nonInteractiveMock.mockImplementation(actual.configureOllamaNonInteractive);
    mockInstalledModels({ "gpt-oss:120b-cloud": true, "llama3.2:3b": true });
    const requests: string[] = [];
    guardedFetchMock.mockImplementation(async ({ url }: { url: string }) => {
      const pathname = new URL(url).pathname;
      requests.push(pathname);
      if (pathname === "/api/me") {
        return {
          response: Response.json({ signin_url: "https://ollama.com/signin" }, { status: 401 }),
          release: vi.fn(async () => {}),
        };
      }
      if (pathname === "/api/show") {
        return {
          response: Response.json({
            capabilities: ["completion", "tools"],
            model_info: { "llama.context_length": 32_768 },
          }),
          release: vi.fn(async () => {}),
        };
      }
      throw new Error("Unexpected Ollama request: " + pathname);
    });
    const ctx = resetContext({ reset: true, customBaseUrl: localBaseUrl });
    const auth = registerProvider().auth[0];
    await expect(auth.validateNonInteractive(ctx)).resolves.toBe(true);
    expect(ctx.opts.customModelId).toBeUndefined();
    const result: OpenClawConfig = await auth.runNonInteractive({
      ...ctx,
      toApiKeyCredential: () => null,
    });
    expect(result.agents?.defaults?.model).toEqual({ primary: "ollama/llama3.2:3b" });
    expect(result.models?.providers?.ollama?.models.map(({ id }) => id)).toEqual(["llama3.2:3b"]);
    expect(requests).not.toContain("/api/pull");
  });

  it("keeps the agent tool but does not advertise node inference when disabled locally", () => {
    const registerNodeHostCommand = vi.fn();
    const registerTool = vi.fn();
    plugin.register(
      createTestPluginApi({
        id: "ollama",
        pluginConfig: { nodeInference: { enabled: false } },
        runtime: createPluginRuntimeMock(),
        registerNodeHostCommand,
        registerTool,
      }),
    );
    expect(registerNodeHostCommand).not.toHaveBeenCalled();
    expect(registerTool).toHaveBeenCalledWith(expect.objectContaining({ name: "node_inference" }));
  });

  it("carries the selected model from provider auth into model preparation", async () => {
    const provider = registerProvider();
    const prompter = {} as never;
    const result = await provider.auth[0].run({
      config: {},
      prompter,
      isRemote: false,
      openUrl: vi.fn(async () => undefined),
    });
    expect(result.configPatch).toEqual(
      ollamaConfig({
        baseUrl: localBaseUrl,
        api: "ollama",
        apiKey: "ollama-local",
        models: [{ id: "qwen-tool", name: "qwen-tool" }],
      }),
    );
    expect(result.profiles).toEqual([]);
    expect(result.defaultModel).toBe("ollama/qwen-tool");
    await provider.onModelSelected?.({
      config: result.configPatch,
      model: result.defaultModel,
      prompter,
    });
    expect(pullMock).toHaveBeenCalledWith({
      config: result.configPatch,
      model: "ollama/qwen-tool",
      prompter,
    });
  });

  it("discovers and prepares a loaded tool-capable model without pulling it", async () => {
    const provider = registerProvider();
    const guided = provider.auth[0].appGuidedSetup;
    mockInstalledModels(
      { "embed-only": false, "unknown-tools": undefined, "qwen-tool": true },
      4_000_000_000,
    );
    await expect(guided?.detect({ config: {}, env: {} })).resolves.toEqual({
      modelRef: "ollama/qwen-tool",
      detail: "qwen-tool at http://127.0.0.1:11434",
    });
    const prepared = await guided?.prepare({
      config: {},
      env: {},
      modelRef: "ollama/qwen-tool",
    });
    expect(prepared).toMatchObject({
      profiles: [],
      defaultModel: "ollama/qwen-tool",
      configPatch: ollamaConfig({
        baseUrl: localBaseUrl,
        api: "ollama",
        models: [{ id: "qwen-tool" }],
      }),
    });
    expect(prepared?.configPatch?.models?.mode).toBe("merge");
    expect(prepared?.configPatch?.models?.providers?.ollama?.models?.[0]).not.toHaveProperty(
      "parameterCount",
    );
    expect(prepared?.configPatch?.models?.providers?.ollama?.apiKey).toBe(OLLAMA_DEFAULT_API_KEY);
    await expect(
      guided?.prepare({ config: {}, env: {}, modelRef: "ollama/unknown-tools" }),
    ).resolves.toBeNull();
    loadedMock.mockResolvedValue({ reachable: true, models: [] });
    await expect(
      guided?.prepare({ config: {}, env: {}, modelRef: "ollama/qwen-tool" }),
    ).resolves.toBeNull();
    expect(modelsMock).toHaveBeenCalledTimes(3);
    expect(pullMock).not.toHaveBeenCalled();
  });

  it("uses the Docker host default for availability detection during Docker setup", async () => {
    modelsMock.mockResolvedValue({ reachable: true, models: [] });
    await registerProvider().auth[0].appGuidedSetup?.detectAvailability?.({
      config: {},
      env: { OPENCLAW_DOCKER_SETUP: "1" },
    });
    expect(modelsMock).toHaveBeenCalledWith("http://host.docker.internal:11434", {});
  });

  it("does not auto-detect installed models that are not loaded", async () => {
    loadedMock.mockResolvedValue({ reachable: true, models: [] });
    await expect(
      registerProvider().auth[0].appGuidedSetup?.detect({ config: {}, env: {} }),
    ).resolves.toBeNull();
    expect(discoveryMock).not.toHaveBeenCalled();
    expect(showMock).not.toHaveBeenCalled();
  });

  it.each(["literal", "SecretRef"] as const)(
    "prepares the exact configured idle model with its runtime context and %s credential",
    async (credential) => {
      const baseUrl = "https://ollama.com.example/v1";
      const contextTokens = 32_768;
      const provider = registerProvider();
      const config = ollamaConfig({
        baseUrl,
        apiKey:
          credential === "literal"
            ? "fixture-access"
            : { source: "env" as const, provider: "default", id: "OLLAMA_SETUP_TEST_KEY" },
        api: "ollama" as const,
        models: [
          {
            ...createModel("qwen-tool", "qwen-tool", { contextWindow: 32_768 }),
            compat: { supportsTools: true },
          },
        ],
      });
      loadedMock.mockResolvedValue({ reachable: true, models: [] });
      mockInstalledModels({ "qwen-tool": true });
      mockShow(["completion", "tools"], 262_144);
      const result = await provider.auth[0].appGuidedSetup?.prepare({
        config,
        env: { OLLAMA_SETUP_TEST_KEY: "fixture-access" },
        modelRef: "ollama/qwen-tool",
      });
      expect(result).toMatchObject({
        defaultModel: "ollama/qwen-tool",
        configPatch: ollamaConfig({
          models: [expect.objectContaining({ id: "qwen-tool" })],
        }),
      });
      const prepared = result?.configPatch?.models?.providers?.ollama?.models?.[0];
      expect(prepared?.contextWindow).toBe(262_144);
      expect(prepared?.contextTokens).toBe(contextTokens);
      expect(showMock).toHaveBeenCalledWith("https://ollama.com.example", "qwen-tool", {
        apiKey: "fixture-access",
      });
      expect(loadedMock).not.toHaveBeenCalled();
    },
  );

  it("skips preferred models whose measured context is below 16k", async () => {
    mockInstalledModels({ "llama3.3:70b": true, "qwen3.5:4b": true });
    showMock.mockImplementation(async (_baseUrl: string, modelId: string) => ({
      contextWindow: modelId === "qwen3.5:4b" ? 8_192 : 16_384,
      capabilities: ["completion", "tools"],
    }));
    await expect(
      registerProvider().auth[0].appGuidedSetup?.detect({ config: {}, env: {} }),
    ).resolves.toEqual({
      modelRef: "ollama/llama3.3:70b",
      detail: "llama3.3:70b at http://127.0.0.1:11434",
    });
  });

  it("keeps environment-backed Ollama access for the completion proposal", async () => {
    const configuredValue = "environment-access";
    const providerAccess = { apiKey: configuredValue };
    const environment = { OLLAMA_API_KEY: configuredValue };
    mockInstalledModels({ "qwen-tool": true });
    const prepared = await registerProvider().auth[0].appGuidedSetup?.prepare({
      config: ollamaConfig({
        baseUrl: "https://ollama.example.com",
        api: "ollama",
        models: [],
      }),
      env: environment,
      modelRef: "ollama/qwen-tool",
    });
    expect(modelsMock).toHaveBeenCalledWith(
      "https://ollama.example.com",
      expect.objectContaining(providerAccess),
    );
    expect(prepared?.configPatch?.models?.providers?.ollama?.apiKey).toBe("OLLAMA_API_KEY");
  });

  it("does not send the ambient Ollama cloud key to automatic localhost discovery", async () => {
    const configuredValue = "cloud-access";
    const environment = { OLLAMA_API_KEY: configuredValue };
    mockInstalledModels({ "qwen-tool": true });
    await registerProvider().auth[0].appGuidedSetup?.detect({ config: {}, env: environment });
    const options = modelsMock.mock.calls.at(-1)?.[1] as
      | { apiKey?: string; quiet?: boolean }
      | undefined;
    expect(options?.apiKey).toBeUndefined();
    expect(loadedMock).toHaveBeenCalledWith(localBaseUrl, {});
  });

  it("honors the Ollama discovery opt-out during app-guided detection", async () => {
    const provider = registerProvider();
    const context = {
      config: discoveryConfig(false),
      env: {},
    };
    await expect(provider.auth[0].appGuidedSetup?.detect(context)).resolves.toBeNull();
    await expect(provider.auth[0].appGuidedSetup?.detectAvailability?.(context)).resolves.toBe(
      false,
    );
    expect(loadedMock).not.toHaveBeenCalled();
    expect(discoveryMock).not.toHaveBeenCalled();
    expect(modelsMock).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "uses live discovery enabled=%s after startup disable",
    async (enabled) => {
      const provider = registerProvider({ discovery: { enabled: false } });
      mockDiscovery([{ id: "llama3.2", name: "Llama 3.2" }]);
      const result = await runCatalog(
        provider,
        enabled
          ? { apiKey: "profile-key", discoveryApiKey: "profile-key" }
          : { apiKey: "", discoveryApiKey: "" },
        discoveryConfig(enabled),
        { OLLAMA_API_KEY: "cloud-key" },
      );
      if (!enabled) {
        expect(result).toBeNull();
        expect(discoveryMock).not.toHaveBeenCalled();
        return;
      }
      expect(discoveryMock).toHaveBeenCalledOnce();
      expect(discoveryMock).toHaveBeenCalledWith(undefined, {
        onListedModels: expect.any(Function),
        discoveryMode: "strict",
        apiKey: "profile-key",
      });
      expect(result).toEqual({
        outcomes: [{ provider: "ollama", status: "ready" }],
        provider: {
          baseUrl: localBaseUrl,
          api: "ollama",
          models: [{ id: "llama3.2", name: "Llama 3.2" }],
          apiKey: "profile-key",
        },
      });
    },
  );

  it("preserves explicit api for configured dynamic Ollama models", async () => {
    const provider = registerProvider();
    vi.stubEnv("OLLAMA_API_KEY", "ollama-live");
    mockDiscovery(
      [
        createModel("qwen3-coder:cloud", "qwen3-coder:cloud", {
          contextWindow: 8192,
          maxTokens: 2048,
        }),
      ],
      "https://ollama.example.com",
    );
    const config = ollamaConfig({
      baseUrl: "https://ollama.example.com/v1",
      api: "openai-completions",
      models: [],
    });
    const context = dynamicContext("qwen3-coder:cloud", config);
    const resolved = await provider.prepareDynamicModel?.(context as never);
    expect(resolved?.provider).toBe("ollama");
    expect(resolved?.id).toBe("qwen3-coder:cloud");
    expect(resolved?.api).toBe("openai-completions");
    expect(resolved?.baseUrl).toBe("https://ollama.example.com/v1");
    expect(discoveryMock).toHaveBeenCalledWith("https://ollama.example.com/v1", {
      quiet: true,
      selectModel: expect.any(Function),
      apiKey: "ollama-live",
    });
  });

  it("returns the exact prepared Ollama model for concurrent credential profiles", async () => {
    const provider = registerProvider();
    const baseUrl = "https://shared-dynamic-ollama.example.com";
    const modelId = "tenant-dynamic-model";
    const configFor = (apiKey: string) =>
      createModelProviderConfig({
        ollama: { baseUrl, api: "ollama" as const, apiKey, models: [] },
      });
    const discoveredFor = (name: string) => ({
      baseUrl,
      api: "ollama" as const,
      models: [createModel(modelId, name, { contextWindow: 8192, maxTokens: 2048 })],
    });
    const completeDiscovery: Array<(result: ReturnType<typeof discoveredFor>) => void> = [];
    const started = Promise.withResolvers<void>();
    discoveryMock.mockImplementation(
      () =>
        new Promise<ReturnType<typeof discoveredFor>>((resolve) => {
          completeDiscovery.push(resolve);
          if (completeDiscovery.length === 2) {
            started.resolve();
          }
        }),
    );
    const prepareFor = (apiKey: string, authProfileId: string) =>
      provider.prepareDynamicModel?.({
        ...dynamicContext(modelId, configFor(apiKey)),
        authProfileId,
      } as never);
    const firstPrepared = prepareFor("first-tenant-access", "ollama:first");
    const secondPrepared = prepareFor("second-tenant-access", "ollama:second");
    await started.promise;
    expect(discoveryMock).toHaveBeenCalledTimes(2);
    completeDiscovery[1]?.(discoveredFor("Second tenant model"));
    await expect(secondPrepared).resolves.toMatchObject({
      id: modelId,
      name: "Second tenant model",
    });
    completeDiscovery[0]?.(discoveredFor("First tenant model"));
    await expect(firstPrepared).resolves.toMatchObject({ id: modelId, name: "First tenant model" });
    expect(discoveryMock).toHaveBeenNthCalledWith(1, baseUrl, {
      quiet: true,
      selectModel: expect.any(Function),
      apiKey: "first-tenant-access",
    });
    expect(discoveryMock).toHaveBeenNthCalledWith(2, baseUrl, {
      quiet: true,
      selectModel: expect.any(Function),
      apiKey: "second-tenant-access",
    });
  });

  it("preserves opaque environment-backed SecretRef value OLLAMA_API_KEY for dynamic discovery", async () => {
    const secretValue = "OLLAMA_API_KEY";
    const provider = registerProvider();
    const baseUrl = "https://secretref-dynamic-ollama.example.com";
    const envId = "VITEST_OLLAMA_DYNAMIC_DISCOVERY_KEY";
    vi.stubEnv(envId, secretValue);
    const config = createModelProviderConfig({
      ollama: {
        baseUrl,
        api: "ollama" as const,
        apiKey: { source: "env" as const, provider: "default", id: envId },
        models: [],
      },
    });
    mockDiscovery([], baseUrl);
    const context = dynamicContext("secretref-dynamic-model", config);
    const resolved = await provider.prepareDynamicModel?.(context as never);
    expect(resolved?.id).toBe("secretref-dynamic-model");
    expect(discoveryMock).toHaveBeenCalledWith(baseUrl, {
      quiet: true,
      selectModel: expect.any(Function),
      apiKey: secretValue,
    });
    expect(showMock).toHaveBeenCalledWith(baseUrl, "secretref-dynamic-model", {
      apiKey: secretValue,
    });
  });

  it("keeps rotated managed SecretRefs request-owned and fails closed when unavailable", async () => {
    const provider = registerProvider();
    const baseUrl = "https://managed-dynamic-ollama.example.com";
    const modelId = "managed-private-model";
    const config = createModelProviderConfig({
      ollama: {
        baseUrl,
        api: "ollama" as const,
        apiKey: { source: "file" as const, provider: "default", id: "/ollama/apiKey" },
        models: [],
      },
    });
    secretMock
      .mockResolvedValueOnce({ value: "managed-dynamic-access" })
      .mockResolvedValueOnce({ value: "rotated-managed-access" })
      .mockResolvedValueOnce({ unresolvedRefReason: "managed credential is unavailable" });
    mockDiscovery(
      [createModel(modelId, "Managed private model", { contextWindow: 8192 })],
      baseUrl,
    );
    mockDiscovery(
      [createModel(modelId, "Rotated managed model", { contextWindow: 8192 })],
      baseUrl,
    );
    const context = dynamicContext(modelId, config);
    await expect(provider.prepareDynamicModel?.(context as never)).resolves.toMatchObject({
      id: modelId,
      name: "Managed private model",
    });
    await expect(provider.prepareDynamicModel?.(context as never)).resolves.toMatchObject({
      id: modelId,
      name: "Rotated managed model",
    });
    await expect(provider.prepareDynamicModel?.(context as never)).resolves.toBeUndefined();
    expect(discoveryMock).toHaveBeenNthCalledWith(2, baseUrl, {
      quiet: true,
      selectModel: expect.any(Function),
      apiKey: "rotated-managed-access",
    });
    expect(discoveryMock).toHaveBeenCalledTimes(2);
  });

  it("keeps exact show metadata on the matching server before probing configured refs", async () => {
    const alternate = "http://localhost:12434";
    const compatible = `${localBaseUrl}/v1`;
    const config = {
      ...configuredRefs("ollama/unrelated"),
      ...ollamaConfig({
        baseUrl: localBaseUrl,
        models: [
          { ...createModel("other", "Other"), baseUrl: alternate },
          { ...createModel("same", "Same"), baseUrl: compatible, api: "openai-completions" },
        ],
      }),
    };
    showMock.mockResolvedValue({ parameterCount: 500_000_000 });
    const rows = await augmentCatalog(registerProvider(), {
      config,
      entries: [
        { provider: "ollama", id: "other", name: "Other", baseUrl: alternate },
        { provider: "ollama", id: "unrelated", name: "Different host", baseUrl: alternate },
        { provider: "ollama", id: "same", name: "Other variant", baseUrl: alternate },
        { provider: "ollama", id: "same", name: "Same", baseUrl: compatible },
      ],
    });
    expect(showMock.mock.calls).toEqual([[localBaseUrl, "same", {}]]);
    expect(rows).toMatchObject([
      { id: "same", baseUrl: compatible, api: "openai-completions", parameterCount: 500_000_000 },
    ]);
  });

  it("probes the first incomplete variant per ID in reference then discovery order", async () => {
    const complete = {
      provider: "ollama",
      name: "Native",
      api: "ollama",
      baseUrl: localBaseUrl,
      parameterCount: 70_000_000_000,
      contextWindow: 128_000,
      reasoning: false,
      input: ["text"],
      compat: { supportsTools: false },
    };
    const compatible = {
      provider: "ollama",
      name: "Compatible",
      api: "openai-completions",
      baseUrl: `${localBaseUrl}/v1`,
    };
    showMock.mockResolvedValue({ parameterCount: 500_000_000 });
    const rows = await augmentCatalog(registerProvider(), {
      config: configuredRefs("ollama/explicit"),
      entries: [
        { ...complete, id: "first-complete" },
        { ...compatible, id: "first-incomplete" },
        { ...complete, id: "first-incomplete" },
        { ...compatible, id: "first-complete" },
        { ...compatible, id: "two-incomplete" },
        { ...complete, id: "two-incomplete", parameterCount: undefined },
        { ...complete, id: "explicit" },
        { ...complete, id: "skipped" },
      ],
    });
    const expected = ["explicit", "first-incomplete", "first-complete", "two-incomplete"];
    expect(showMock.mock.calls).toEqual(expected.map((id) => [localBaseUrl, id, {}]));
    expect(rows).toMatchObject(
      expected.map((id) => {
        const { name, api, baseUrl } = id === "explicit" ? complete : compatible;
        return { id, name, api, baseUrl, parameterCount: 500_000_000 };
      }),
    );
  });

  it("reconciles configured refs and incomplete catalog rows without probing complete rows", async () => {
    showMock.mockResolvedValue({
      contextWindow: 1_048_576,
      parameterCount: 4_000_000_000,
      capabilities: ["completion", "tools", "thinking", "vision"],
    });
    const rows = await augmentCatalog(registerProvider(), {
      config: {
        agents: {
          defaults: {
            heartbeat: { model: "ollama/heartbeat:cloud" },
            model: { primary: "openai/gpt-5.5", fallbacks: ["ollama/global-fallback:cloud"] },
          },
          entries: { ops: { model: { primary: "ollama/per-agent:cloud@work" } } },
        },
      },
      entries: [
        {
          provider: "ollama",
          id: "minimax-m3:cloud",
          name: "Configured Minimax M3",
          api: "openai-completions",
          contextWindow: 128_000,
        },
        {
          provider: "ollama",
          id: "fully-configured",
          name: "Fully configured",
          parameterCount: 70_000_000_000,
          contextWindow: 128_000,
          reasoning: false,
          input: ["text"],
          compat: { supportsTools: false },
        },
      ],
    });
    const expected = [
      ["global-fallback:cloud", "global-fallback:cloud", "ollama"],
      ["heartbeat:cloud", "heartbeat:cloud", "ollama"],
      ["per-agent:cloud", "per-agent:cloud", "ollama"],
      ["minimax-m3:cloud", "Configured Minimax M3", "openai-completions"],
    ];
    expect(showMock.mock.calls).toEqual(expected.map(([id]) => [localBaseUrl, id, {}]));
    expect(rows).toEqual(
      expected.map(([id, name, api]) =>
        expect.objectContaining({
          provider: "ollama",
          id,
          name,
          api,
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 1_048_576,
          parameterCount: 4_000_000_000,
          compat: {
            supportsTools: true,
            supportsUsageInStreaming: true,
            supportsJsonSchemaResponseFormat: false,
          },
        }),
      ),
    );
  });

  it.each([
    {
      name: "configured remote credential",
      providerId: "ollama",
      modelId: "remote-new",
      baseUrl: "https://ollama.example.test",
      configuredKey: "remote-key",
      env: {},
      resolved: { apiKey: "" },
      expectedKey: "remote-key",
      capabilities: ["completion", "tools", "thinking"],
    },
    {
      name: "explicit local SecretRef",
      providerId: "ollama",
      modelId: "local-secured",
      baseUrl: localBaseUrl,
      configuredKey: { source: "env", provider: "default", id: "LOCAL_OLLAMA_API_KEY" },
      env: { LOCAL_OLLAMA_API_KEY: "local-key", OLLAMA_API_KEY: "ambient-cloud-key" },
      resolved: { apiKey: "LOCAL_OLLAMA_API_KEY", discoveryApiKey: "local-key" },
      expectedKey: "local-key",
      capabilities: ["completion", "tools", "thinking"],
    },
    {
      name: "ambient cloud credential excluded from local probe",
      providerId: "ollama",
      modelId: "local-open",
      env: { OLLAMA_API_KEY: "ambient-cloud-key" },
      resolved: { apiKey: "OLLAMA_API_KEY", discoveryApiKey: "ambient-cloud-key" },
      expectedKey: undefined,
      capabilities: ["completion", "tools"],
    },
    {
      name: "resolved cloud credential instead of marker",
      providerId: "ollama-cloud",
      modelId: "cloud-new:cloud",
      env: {},
      resolved: { apiKey: "secretref-managed", discoveryApiKey: "cloud-key" },
      expectedKey: "cloud-key",
      capabilities: ["completion", "thinking"],
    },
  ])("authenticates catalog probes with $name", async (entry) => {
    const provider =
      entry.providerId === "ollama" ? registerProvider() : registerOllamaCloudProvider();
    mockShow(entry.capabilities);
    const rows = await augmentCatalog(provider, {
      config: {
        ...configuredRefs(`${entry.providerId}/${entry.modelId}`),
        ...(entry.baseUrl
          ? ollamaConfig({ baseUrl: entry.baseUrl, api: "ollama", apiKey: entry.configuredKey })
          : {}),
      },
      env: entry.env,
      resolveProviderApiKey: () => entry.resolved,
    });
    const baseUrl = entry.baseUrl ?? (entry.providerId === "ollama" ? localBaseUrl : cloudBaseUrl);
    expect(showMock.mock.calls).toEqual([
      entry.expectedKey
        ? [baseUrl, entry.modelId, { apiKey: entry.expectedKey }]
        : [baseUrl, entry.modelId, {}],
    ]);
    expect(rows).toMatchObject([
      { provider: entry.providerId, id: entry.modelId, contextWindow: 1_048_576 },
    ]);
  });

  it("does not probe Ollama Cloud catalog with non-secret auth markers", async () => {
    const provider = registerOllamaCloudProvider();
    const rows = await augmentCatalog(provider, {
      config: configuredRefs("ollama-cloud/cloud-new:cloud"),
      env: { OLLAMA_API_KEY: "secretref-managed" }, // pragma: allowlist secret
      resolveProviderApiKey: vi.fn(() => ({
        apiKey: "secretref-managed", // pragma: allowlist secret
      })),
    });
    expect(showMock).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  it("bounds configured Ollama show probes", async () => {
    const provider = registerProvider();
    let active = 0;
    let maxActive = 0;
    showMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return {
        contextWindow: 1_048_576,
        capabilities: ["completion", "thinking"],
      };
    });
    const rows = await augmentCatalog(provider, {
      entries: Array.from({ length: 10 }, (_, index) => ({
        provider: "ollama",
        id: `model-${index}:cloud`,
        name: `model-${index}:cloud`,
      })),
    });
    expect(rows).toHaveLength(8);
    expect(showMock).toHaveBeenCalledTimes(8);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  it("keeps unknown requested Ollama models unresolved when show inspection fails", async () => {
    const provider = registerProvider();
    vi.stubEnv("OLLAMA_API_KEY", "ollama-local");
    mockDiscovery([]);
    showMock.mockResolvedValueOnce({ showInspectionFailed: true });
    const context = dynamicContext("depseek-v4-pro:cloud");
    await expect(provider.prepareDynamicModel?.(context as never)).resolves.toBeUndefined();
  });

  it.each(["embedding", "reranking"])(
    "rejects %s-only show results for both chat lookup paths",
    async (capability) => {
      const provider = registerProvider();
      vi.stubEnv("OLLAMA_API_KEY", "ollama-local");
      mockDiscovery([]);
      showMock.mockResolvedValue({ capabilities: [capability], parameterCount: 500_000_000 });
      const id = "custom-4b";
      await expect(
        provider.prepareDynamicModel?.(dynamicContext(id) as never),
      ).resolves.toBeUndefined();
      await expect(
        augmentCatalog(provider, { entries: [{ provider: "ollama", id, name: id }] }),
      ).resolves.toEqual([]);
      expect(showMock).toHaveBeenCalledTimes(2);
    },
  );

  it("uses an exact tag ahead of an earlier latest alias", async () => {
    const provider = registerProvider();
    vi.stubEnv("OLLAMA_API_KEY", "ollama-local");
    mockDiscovery([
      { ...buildOllamaModelDefinition("local:latest"), parameterCount: 70_000_000_000 },
      { ...buildOllamaModelDefinition("local"), parameterCount: 8_000_000_000 },
    ]);
    await expect(provider.prepareDynamicModel?.(dynamicContext("local"))).resolves.toMatchObject({
      id: "local",
      parameterCount: 8_000_000_000,
    });
    expect(showMock).not.toHaveBeenCalled();
  });

  it("does not use a latest alias as evidence that the requested ID supports chat", async () => {
    const provider = registerProvider();
    vi.stubEnv("OLLAMA_API_KEY", "ollama-local");
    mockDiscovery([
      { ...buildOllamaModelDefinition("local:latest"), parameterCount: 8_000_000_000 },
    ]);
    mockShow(["embedding"]);
    await expect(provider.prepareDynamicModel?.(dynamicContext("local"))).resolves.toBeUndefined();
    expect(showMock).toHaveBeenCalledOnce();
  });

  it("retains a requested model's declared size when show has no other metadata", async () => {
    const provider = registerProvider();
    vi.stubEnv("OLLAMA_API_KEY", "ollama-local");
    mockDiscovery([]);
    showMock.mockResolvedValueOnce({ parameterCount: 70_000_000_000 });
    await expect(
      provider.prepareDynamicModel?.(dynamicContext("custom-4b") as never),
    ).resolves.toMatchObject({ id: "custom-4b", parameterCount: 70_000_000_000 });
  });

  it.each([
    {
      name: "remote",
      providerId: "ollama-cloud",
      baseUrl: cloudBaseUrl,
      model: "kimi-k2.6",
      modelName: "Kimi K2.6",
    },
    {
      name: "mapped 127/8 loopback",
      providerId: "ollama-alt-local",
      baseUrl: "http://[::ffff:7f00:2]:11434",
      model: "llama3.2",
      modelName: "Llama 3.2",
    },
  ])(
    "resolves implicit discovery with a custom $name provider",
    async ({ name, providerId, baseUrl, model, modelName }) => {
      const provider = registerProvider();
      mockDiscovery([]);
      const result = await runCatalog(
        provider,
        { apiKey: "ollama-live" },
        createModelProviderConfig({
          [providerId]: {
            api: "ollama",
            baseUrl,
            models: [createModel(model, modelName)],
          },
        }),
        { NODE_ENV: "development", OLLAMA_API_KEY: "ollama-live" },
      );
      if (name === "remote") {
        expect(result).toBeNull();
        expect(discoveryMock).not.toHaveBeenCalled();
      } else {
        expect(result?.provider.baseUrl).toBe(localBaseUrl);
      }
    },
  );

  it.each([
    {
      name: "keeps empty default provider stubs unauthenticated and undiscovered",
      providerPatch: { baseUrl: localBaseUrl },
      mintsAuth: false,
      checkCatalog: true,
    },
    {
      name: "mints synthetic auth for non-default baseURL alias config",
      providerPatch: { baseURL: "http://remote-ollama:11434" },
      mintsAuth: true,
      checkCatalog: false,
    },
  ])("$name", async ({ providerPatch, mintsAuth, checkCatalog }) => {
    const provider = registerProvider();
    const providerConfig = { api: "ollama", models: [], ...providerPatch };
    const auth = provider.resolveSyntheticAuth?.({ providerConfig });
    if (mintsAuth) {
      expect(auth).toEqual({
        apiKey: "ollama-local",
        source: "models.providers.ollama (synthetic local key)",
        mode: "api-key",
      });
    } else {
      expect(auth).toBeUndefined();
    }
    if (checkCatalog) {
      await expect(
        runCatalog(provider, { apiKey: "" }, ollamaConfig(providerConfig)),
      ).resolves.toBeNull();
      expect(discoveryMock).not.toHaveBeenCalled();
    }
  });

  it.each([true, false])(
    "authenticates cloud catalog discovery with GLM-5.2 listed=%s",
    async (listed) => {
      const provider = registerOllamaCloudProvider();
      mockDiscovery([buildOllamaModelDefinition(listed ? "glm-5.2" : "kimi-k2.6")], cloudBaseUrl);
      if (!listed) {
        mockShow(["completion", "thinking", "tools"], 1_000_000);
      }
      const result = await runCatalog(
        provider,
        {
          apiKey: listed ? "OLLAMA_API_KEY" : "secretref-managed",
          discoveryApiKey: "cloud-key",
        },
        {
          agents: { defaults: { model: { primary: "ollama-cloud/glm-5.2" } } },
        },
      );
      expect(discoveryMock).toHaveBeenCalledWith(cloudBaseUrl, {
        apiKey: "cloud-key",
        discoveryMode: "strict",
      });
      if (listed) {
        expect(result?.provider.apiKey).toBe("OLLAMA_API_KEY");
        expect(result?.provider.models).toContainEqual(
          expect.objectContaining({ id: "glm-5.2", name: "glm-5.2" }),
        );
        return;
      }
      expect(showMock).toHaveBeenCalledWith(cloudBaseUrl, "glm-5.2", {
        apiKey: "cloud-key",
      });
      expect(result?.provider.models).toContainEqual(
        expect.objectContaining({
          id: "glm-5.2",
          contextWindow: 1_000_000,
          maxTokens: 131_072,
          reasoning: true,
        }),
      );
    },
  );

  it("selects Ollama chat limits and off effort before serializing compatible requests", () => {
    const provider = registerProvider();
    const model: ProviderRuntimeModel = {
      ...createModel("local", "Local", { reasoning: true }),
      provider: "ollama",
      api: "openai-completions",
      baseUrl: localBaseUrl + "/v1",
    };
    const resolve = (overrides: Partial<ProviderRuntimeModel> = {}) => {
      const selected = { ...model, ...overrides };
      return (
        provider.normalizeResolvedModel?.({
          provider: selected.provider,
          modelId: selected.id,
          model: selected,
          config: ollamaConfig({ baseUrl: localBaseUrl, api: "openai-completions", models: [] }),
        }) ?? selected
      ).compat;
    };
    expect(resolve({ compat: { supportsTools: true } })).toMatchObject({
      supportsTools: true,
      maxTokensField: "max_tokens",
      reasoningEffortMap: { off: "none", none: "none" },
    });
    const explicit = {
      maxTokensField: "max_completion_tokens",
      reasoningEffortMap: { off: "minimal" },
    } as const;
    expect(resolve({ compat: explicit })).toEqual(explicit);
    expect(resolve({ reasoning: false })?.reasoningEffortMap).toBeUndefined();
    expect(resolve({ thinkingLevelMap: { off: null } })?.reasoningEffortMap).toBeUndefined();
    expect(
      resolve({ compat: { supportsReasoningEffort: false } })?.reasoningEffortMap,
    ).toBeUndefined();
    expect(
      resolve({ compat: { supportedReasoningEfforts: ["low"] } })?.reasoningEffortMap,
    ).toBeUndefined();
    expect(resolve({ baseUrl: cloudBaseUrl + "/v1" })).toBeUndefined();
    expect(resolve({ baseUrl: "https://api.ollama.com/v1" })).toBeUndefined();
    expect(resolve({ provider: "ollama-cloud" })).toBeUndefined();
    expect(resolve({ id: "remote:cloud" })).toBeUndefined();
    expect(resolve({ api: "ollama" })).toBeUndefined();
  });

  it.each([undefined, 0.5])("wraps compatible chat with num_ctx=%s", async (numCtx) => {
    const provider = registerProvider();
    const payloadResult = Promise.resolve();
    const onPayload = vi.fn((payload: unknown) => {
      expect(payload).toEqual({ options: { temperature: 0.1, num_ctx: 32_768 } });
      return payloadResult;
    });
    const baseStreamFn = vi.fn(async (_model, _context, options) => {
      const payload: Record<string, unknown> = { options: { temperature: 0.1 } };
      await expect(options?.onPayload?.(payload, _model)).resolves.toBeUndefined();
      return {} as never;
    });
    const wrapped = provider.wrapStreamFn?.({
      config: ollamaConfig({
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:11434/v1",
        models: [],
      }),
      provider: "ollama",
      modelId: "qwen3:32b",
      model: {
        api: "openai-completions",
        provider: "ollama",
        id: "qwen3:32b",
        baseUrl: "http://127.0.0.1:11434/v1",
        contextWindow: 202_752,
        contextTokens: 32_768,
        ...(numCtx === undefined ? {} : { params: { num_ctx: numCtx } }),
      },
      streamFn: baseStreamFn,
    });
    if (!wrapped) {
      throw new Error("expected Ollama OpenAI-compatible stream wrapper");
    }
    const selected = {
      ...createModel("qwen3:32b", "Qwen"),
      api: "openai-completions",
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
    };
    await wrapped(selected, { messages: [] }, { onPayload });
    expect(await wrapped.resolveRequestOutputTokens?.(selected, { maxTokens: 1200 }, 1200)).toEqual(
      { maxTokens: 1200, contextWindow: 32_768 },
    );
    expect(
      await wrapped.resolveRequestOutputTokens?.(
        selected,
        { extraBody: { options: { num_ctx: 28_000 } } },
        1200,
      ),
    ).toEqual({ maxTokens: 1200, contextWindow: 28_000 });
    expect(
      await wrapped.resolveRequestOutputTokens?.(
        selected,
        { extraBody: { options: { temperature: 0.1 } } },
        1200,
      ),
    ).toBeNull();
    expect(baseStreamFn).toHaveBeenCalledTimes(1);
    expect(onPayload).toHaveBeenCalledOnce();
  });

  it("does not start the ollama stream after cancellation during wrapper preparation", async () => {
    const api = "ollama";
    const provider = registerProvider();
    const controller = new AbortController();
    const reason = new Error("stream canceled during preparation");
    const baseStreamFn = vi.fn(() => ({}) as never);
    const model = {
      api,
      provider: "ollama",
      id: "qwen3:32b",
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindow: 32_768,
    };
    const wrapped = expectDefined(
      provider.wrapStreamFn?.({
        provider: "ollama",
        modelId: model.id,
        model,
        streamFn: baseStreamFn,
        thinkingLevel: "high",
      }),
      "Ollama stream wrapper",
    );
    const pending = wrapped(model as never, { messages: [] }, { signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(baseStreamFn).not.toHaveBeenCalled();
  });

  it("selects cloud native transport with the default URL only for api=ollama", () => {
    const provider = registerOllamaCloudProvider();
    const createStream = (api: "ollama" | "openai-completions") =>
      provider.createStreamFn?.({
        config: {},
        provider: "ollama-cloud",
        model: { api, id: "qwen3:32b", provider: "ollama-cloud" },
      });
    expect(createStream("openai-completions")).toBeUndefined();
    expect(streamMock).not.toHaveBeenCalled();
    expect(createStream("ollama")).toBeDefined();
    expect(streamMock).toHaveBeenCalledOnce();
    expect(streamMock.mock.calls[0]?.[0]?.providerBaseUrl).toBe(cloudBaseUrl);
  });

  it("preserves the configured provider key for local-service acquisition", () => {
    const provider = registerProvider();
    provider.createStreamFn?.({
      config: {
        models: {
          providers: {
            "Ollama-GPU": {
              api: "ollama",
              baseURL: "http://127.0.0.1:11435",
              models: [],
            },
          },
        },
      },
      model: {
        id: "llama3.2",
        provider: "ollama-gpu",
        api: "ollama",
      },
      provider: "ollama-gpu",
    } as never);
    expect(streamMock.mock.calls[0]?.[0]).toMatchObject({
      providerBaseUrl: "http://127.0.0.1:11435",
      localService: {
        providerId: "Ollama-GPU",
        acquire: expect.any(Function),
      },
    });
  });
});

describe("Ollama runtime context discovery", () => {
  it.each([
    { name: "listed model", listed: true, window: 16_384, expected: 16_384 },
    { name: "show-only model", listed: false, window: 16_384, expected: 16_384 },
    {
      name: "show-only model with a larger window",
      listed: false,
      window: 65_536,
      expected: 32_768,
    },
  ])("bounds discovered context by the configured window: $name", async (testCase) => {
    const provider = expectDefined(registerProvider(), "Ollama provider");
    const model = createModel("qwen-tool", "Qwen Tool", { contextWindow: 131_072 });
    mockDiscovery(testCase.listed ? [{ ...model, contextTokens: 32_768 }] : []);
    if (!testCase.listed) {
      mockShow(["completion"], 131_072);
    }
    const context = dynamicContext(
      model.id,
      ollamaConfig({
        api: "ollama",
        baseUrl: localBaseUrl,
        apiKey: "ollama-local",
        models: [{ ...model, contextWindow: testCase.window, params: { keep_alive: "15m" } }],
      }),
    );
    expect(provider.preferRuntimeResolvedModel?.(context)).toBe(true);
    await expect(provider.prepareDynamicModel?.(context)).resolves.toMatchObject({
      contextWindow: 131_072,
      contextTokens: testCase.expected,
    });
  });

  it.each([
    { name: "only keep_alive", model: {}, expected: true },
    { name: "subunit num_ctx", model: { params: { num_ctx: 0.5 } }, expected: true },
    { name: "explicit contextTokens", model: { contextTokens: 8_192 }, expected: false },
    { name: "explicit num_ctx", model: { params: { num_ctx: 6_144 } }, expected: false },
    {
      name: "different model endpoint",
      model: { baseUrl: "http://localhost:12434" },
      expected: false,
    },
    { name: "a compatible route", model: { api: "openai-completions" as const }, expected: false },
    { name: "disabled discovery", model: {}, disabled: true, expected: false },
  ])("opts in configured native models without a context cap: $name", (testCase) => {
    const provider = expectDefined(registerProvider(), "Ollama provider");
    const config = {
      ...ollamaConfig({
        baseUrl: localBaseUrl,
        api: "ollama",
        models: [
          { id: "qwen-tool", name: "qwen-tool", params: { keep_alive: "15m" }, ...testCase.model },
        ],
      }),
      ...(testCase.disabled
        ? { plugins: { entries: { ollama: { config: { discovery: { enabled: false } } } } } }
        : {}),
    };
    expect(
      provider.preferRuntimeResolvedModel?.({
        provider: "ollama",
        modelId: "qwen-tool",
        config,
      }),
    ).toBe(testCase.expected);
  });
});

describe("Ollama runtime thinking map precedence", () => {
  const model = createModel("qwen-tool", "Qwen Tool", { reasoning: true });
  const serverMap = { low: "low", high: "high" };
  const configuredMap = { high: "low" };

  it.each([
    {
      name: "listed model",
      listed: true,
      thinkingLevelMap: configuredMap,
      expected: configuredMap,
    },
    {
      name: "show-only model",
      listed: false,
      thinkingLevelMap: configuredMap,
      expected: configuredMap,
    },
    { name: "unconfigured map", listed: true, thinkingLevelMap: undefined, expected: serverMap },
  ])("retains context and the correct thinking map for a $name", async (testCase) => {
    const provider = expectDefined(registerProvider(), "Ollama provider");
    mockDiscovery(testCase.listed ? [{ ...model, thinkingLevelMap: serverMap }] : []);
    if (!testCase.listed) {
      showMock.mockResolvedValueOnce({
        contextWindow: 131_072,
        capabilities: ["completion", "thinking"],
        thinkingLevelMap: serverMap,
      });
    }
    const context = dynamicContext(
      model.id,
      ollamaConfig({
        api: "ollama",
        baseUrl: localBaseUrl,
        apiKey: "ollama-local",
        models: [
          { ...model, thinkingLevelMap: testCase.thinkingLevelMap, params: { keep_alive: "15m" } },
        ],
      }),
    );
    expect(provider.preferRuntimeResolvedModel?.(context)).toBe(true);
    await expect(provider.prepareDynamicModel?.(context)).resolves.toMatchObject({
      contextTokens: 32_768,
      thinkingLevelMap: testCase.expected,
    });
  });
});
