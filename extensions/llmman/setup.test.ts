import { expectDefined } from "@openclaw/normalization-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  capturePluginRegistration,
  createTestWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { applyProviderAuthConfigPatch } from "openclaw/plugin-sdk/provider-auth";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/provider-setup";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "./index.js";

const llmman = expectDefined(capturePluginRegistration(plugin).providers[0], "llmman provider");
const method = expectDefined(
  llmman.auth.find(({ id }) => id === "local"),
  "llmman local method",
);
const setup = expectDefined(method.appGuidedSetup, "llmman app-guided setup");

const chat = { id: "docker.io/ai/qwen3.8:latest", meta: { n_ctx_train: 262_144 } };
const small = { id: "docker.io/ai/gemma4:latest", meta: { n_ctx: 8192, n_ctx_train: 131_072 } };
const declaredRow = {
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
};
const embedding = { id: "docker.io/ai/nomic-embed-text:latest", type: "embedding" };

function configured(baseUrl: string, provider: Partial<ModelProviderConfig> = {}): OpenClawConfig {
  return {
    agents: { defaults: { model: { primary: "openai/gpt-5.5" } } },
    models: { providers: { llmman: { baseUrl, models: [], ...provider } } },
  };
}

async function withLlmman(
  options: { models?: unknown[]; key?: string; status?: number; delayMs?: number },
  run: (baseUrl: string, requests: Array<string | undefined>) => Promise<void>,
) {
  const requests: Array<string | undefined> = [];
  await withServer(
    (request, response) => {
      requests.push(`${request.method} ${request.url}`);
      const allowed = !options.key || request.headers.authorization === `Bearer ${options.key}`;
      response.writeHead(allowed ? (options.status ?? 200) : 401, {
        "content-type": "application/json",
      });
      const body = JSON.stringify(allowed ? { data: options.models ?? [] } : {});
      setTimeout(() => response.end(body), options.delayMs ?? 0);
    },
    (origin) => run(`${origin}/v1`, requests),
  );
}

function authContext(config: OpenClawConfig, text = vi.fn(async () => "")): ProviderAuthContext {
  return {
    config,
    env: {},
    prompter: createTestWizardPrompter({ text }),
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    allowSecretRefPrompt: false,
    isRemote: false,
    openUrl: async () => {},
    oauth: { createVpsAwareHandlers: vi.fn() },
  } as ProviderAuthContext;
}

beforeEach(() => {
  vi.stubEnv("LLMMAN_API_KEY", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("offers a chat model with enough context and saves it without a key", async () => {
  await withLlmman({ models: [embedding, small, chat] }, async (baseUrl, requests) => {
    const config = configured(baseUrl);
    const before = structuredClone(config);
    const modelRef = `llmman/${chat.id}`;
    await expect(setup.detect({ config, env: {} })).resolves.toEqual({
      modelRef,
      detail: `${chat.id} at ${baseUrl}`,
    });
    expect(config).toEqual(before);
    expect(requests).toEqual(["GET /v1/models"]);

    const prepared = expectDefined(await setup.prepare({ config, env: {}, modelRef }), "setup");
    expect(prepared).toMatchObject({ profiles: [], defaultModel: modelRef });
    const next = applyProviderAuthConfigPatch(config, prepared.configPatch);
    expect(next.agents).toEqual(before.agents);
    expect(next.models?.providers?.llmman).toMatchObject({
      baseUrl,
      api: "openai-completions",
      apiKey: "llmman-local",
      models: [],
    });
  });
});

it("looks at the default address when nothing is configured", async () => {
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      requested.push(String(input instanceof Request ? input.url : input));
      return Response.json({ data: [small] });
    }),
  );
  const modelRef = `llmman/${small.id}`;
  await expect(setup.detect({ config: {}, env: {} })).resolves.toMatchObject({ modelRef });
  expect(requested).toEqual(["http://127.0.0.1:17434/v1/models"]);

  const credential = { type: "api_key", provider: "llmman", key: "llmman-local" };
  const saved = { profiles: [{ profileId: "llmman:default", credential }], defaultModel: modelRef };
  await expect(setup.prepare({ config: {}, env: {}, modelRef })).resolves.toEqual(saved);
  vi.stubEnv("LLMMAN_API_KEY", "env-key");
  await expect(setup.prepare({ config: {}, env: {}, modelRef })).resolves.toEqual({
    ...saved,
    profiles: [],
  });
});

it("keeps the settings and models of a configured provider", async () => {
  await withLlmman({ models: [chat, small], key: "saved-key" }, async (baseUrl) => {
    const declared = { ...declaredRow, id: chat.id, name: "My Qwen" };
    const provider = { apiKey: "saved-key", timeoutSeconds: 300, models: [declared] };
    const config = configured(baseUrl, provider);
    const modelRef = `llmman/${chat.id}`;
    const prepared = await setup.prepare({ config, env: {}, modelRef });
    const next = applyProviderAuthConfigPatch(config, prepared?.configPatch);
    expect(next.models?.providers?.llmman).toEqual({
      baseUrl,
      api: "openai-completions",
      ...provider,
    });
  });
});

it.each([
  { name: "no models", options: {}, available: true, error: /no chat model.*llmman pull/ },
  {
    name: "only an embedding model",
    options: { models: [embedding] },
    available: true,
    error: /no chat model.*llmman pull/,
  },
  { name: "a server error", options: { status: 503 }, available: false, error: /HTTP 503/ },
])("reports $name", async ({ options, available, error }) => {
  await withLlmman(options, async (baseUrl) => {
    const config = configured(baseUrl);
    await expect(setup.detect({ config, env: {} })).resolves.toBeNull();
    await expect(setup.detectAvailability?.({ config, env: {} })).resolves.toBe(available);
    await expect(method.run(authContext(config))).rejects.toThrow(error);
  });
});

it("says how to start llmman when no server answers", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }),
  );
  await expect(setup.detect({ config: {}, env: {} })).resolves.toBeNull();
  await expect(setup.detectAvailability?.({ config: {}, env: {} })).resolves.toBe(false);
  await expect(method.run(authContext({}))).rejects.toThrow(
    /could not reach llmman at http:\/\/127\.0\.0\.1:17434\/v1.*llmman serve/,
  );
});

it("asks for a key only when the server wants one", async () => {
  await withLlmman({ models: [chat], key: "right-key" }, async (baseUrl) => {
    const config = configured(baseUrl, { apiKey: "llmman-local" });
    const modelRef = `llmman/${chat.id}`;
    await expect(setup.detect({ config, env: {} })).resolves.toBeNull();
    await expect(setup.detectAvailability?.({ config, env: {} })).resolves.toBe(false);

    const wrong = authContext(
      config,
      vi.fn(async () => "wrong-key"),
    );
    await expect(method.run(wrong)).rejects.toThrow(/rejected the API key.*LLMMAN_API_KEYS/);

    const text = vi.fn(async () => "right-key");
    const result = await method.run(authContext(config, text));
    expect(text).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      defaultModel: modelRef,
      profiles: [{ credential: { type: "api_key", provider: "llmman", key: "right-key" } }],
    });
    const next = applyProviderAuthConfigPatch(config, result.configPatch);
    expect(next.models?.providers?.llmman?.apiKey).toBeUndefined();
  });
  await withLlmman({ models: [chat] }, async (baseUrl) => {
    const text = vi.fn(async () => "unused");
    await method.run(authContext(configured(baseUrl), text));
    expect(text).not.toHaveBeenCalled();
  });
});

it("uses the address, key and models of a provider entry saved with other casing", async () => {
  await withLlmman({ models: [chat, small], key: "saved-key" }, async (baseUrl) => {
    const entry = { baseUrl, apiKey: "saved-key", timeoutSeconds: 300, models: [] };
    const config: OpenClawConfig = { models: { providers: { LLMMAN: entry } } };
    const modelRef = `llmman/${chat.id}`;
    await expect(setup.detect({ config, env: {} })).resolves.toEqual({
      modelRef,
      detail: `${chat.id} at ${baseUrl}`,
    });
    const prepared = await setup.prepare({ config, env: {}, modelRef });
    const providers = applyProviderAuthConfigPatch(config, prepared?.configPatch).models?.providers;
    expect(Object.keys(providers ?? {})).toEqual(["llmman"]);
    expect(providers?.llmman).toMatchObject({
      baseUrl,
      apiKey: "saved-key",
      timeoutSeconds: 300,
      models: [],
    });
  });
});

it.each<{ setting: string; provider: Partial<ModelProviderConfig> }>([
  {
    setting: "request.auth",
    provider: { request: { auth: { mode: "authorization-bearer", token: "old-key" } } },
  },
  {
    setting: "request.headers",
    provider: { request: { headers: { authorization: "Bearer old-key" } } },
  },
  { setting: "headers", provider: { headers: { Authorization: "Bearer old-key" } } },
])("names $setting when llmman rejects the credential set there", async ({ setting, provider }) => {
  await withLlmman({ models: [chat], key: "right-key" }, async (baseUrl) => {
    const text = vi.fn(async () => "right-key");
    await expect(method.run(authContext(configured(baseUrl, provider), text))).rejects.toThrow(
      `models.providers.llmman.${setting}.`,
    );
    expect(text).not.toHaveBeenCalled();
  });
});

it("replaces a saved no-auth setting when the server now needs a key", async () => {
  await withLlmman({ models: [chat], key: "right-key" }, async (baseUrl) => {
    const config = configured(baseUrl, { api: "openai-completions", auth: "none" });
    const result = await method.run(
      authContext(
        config,
        vi.fn(async () => "right-key"),
      ),
    );
    const next = applyProviderAuthConfigPatch(config, result.configPatch);
    expect(next.models?.providers?.llmman?.auth).toBeUndefined();
  });
});

it("ranks a model by the smaller context declared for it", async () => {
  const gemma = { id: "gemma4", meta: { n_ctx_train: 32_768 } };
  const qwen = { id: "qwen2.5-coder", meta: { n_ctx_train: 32_768 } };
  await withLlmman({ models: [gemma, qwen] }, async (baseUrl) => {
    const declared = { ...declaredRow, id: gemma.id, name: gemma.id };
    await expect(setup.detect({ config: configured(baseUrl), env: {} })).resolves.toMatchObject({
      modelRef: "llmman/gemma4",
    });
    await expect(
      setup.detect({ config: configured(baseUrl, { models: [declared] }), env: {} }),
    ).resolves.toMatchObject({ modelRef: "llmman/qwen2.5-coder" });
  });
});

it("does not offer a model the server no longer lists", async () => {
  await withLlmman({ models: [chat] }, async (baseUrl) => {
    await expect(
      setup.prepare({ config: configured(baseUrl), env: {}, modelRef: "llmman/gone" }),
    ).resolves.toBeNull();
  });
});

it("offers and sets up only models that the agent's model policy allows", async () => {
  const gemma = { id: "gemma4", meta: { n_ctx_train: 131_072 } };
  const qwen = { id: "qwen2.5-coder", meta: { n_ctx_train: 32_768 } };
  await withLlmman({ models: [gemma, qwen] }, async (baseUrl) => {
    const open = configured(baseUrl);
    const withPolicy = (allow: string[], helperAllow?: string[]): OpenClawConfig => ({
      ...open,
      agents: {
        defaults: { ...open.agents?.defaults, modelPolicy: { allow } },
        entries: {
          main: {},
          ...(helperAllow ? { helper: { modelPolicy: { allow: helperAllow } } } : {}),
        },
      },
    });
    const gemmaRef = { modelRef: "llmman/gemma4" };
    const qwenRef = { modelRef: "llmman/qwen2.5-coder" };
    await expect(setup.detect({ config: open, env: {} })).resolves.toMatchObject(gemmaRef);

    const config = withPolicy(["openai/*", "llmman/qwen*"]);
    await expect(setup.detect({ config, env: {} })).resolves.toMatchObject(qwenRef);
    await expect(setup.prepare({ config, env: {}, ...gemmaRef })).resolves.toBeNull();
    for (const result of [
      await setup.prepare({ config, env: {}, ...qwenRef }),
      await method.run(authContext(config)),
    ]) {
      expect(result?.defaultModel).toBe(qwenRef.modelRef);
    }

    const helper = { config: withPolicy(["llmman/qwen*"], ["llmman/gemma4"]), agentId: "helper" };
    await expect(setup.detect({ ...helper, env: {} })).resolves.toMatchObject(gemmaRef);
    await expect(method.run({ ...authContext(helper.config), ...helper })).resolves.toMatchObject({
      defaultModel: gemmaRef.modelRef,
    });

    const refused = withPolicy(["openai/*"]);
    await expect(setup.detect({ config: refused, env: {} })).resolves.toBeNull();
    await expect(method.run(authContext(refused))).rejects.toThrow(
      /model policy allows none.*"llmman\/gemma4".*modelPolicy\.allow/,
    );
  });
});

it("is not limited by the model list that setup itself extends", async () => {
  await withLlmman({ models: [chat] }, async (baseUrl) => {
    const config = configured(baseUrl);
    config.agents = { defaults: { models: { "openai/gpt-5.5": {} } } };
    await expect(setup.detect({ config, env: {} })).resolves.toMatchObject({
      modelRef: `llmman/${chat.id}`,
    });
  });
});

it("writes the models it found when only configured models are used", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ data: [chat] })),
  );
  const config: OpenClawConfig = { models: { mode: "replace" } };
  const modelRef = `llmman/${chat.id}`;
  await expect(setup.detect({ config, env: {} })).resolves.toMatchObject({ modelRef });
  const prepared = await setup.prepare({ config, env: {}, modelRef });
  expect(applyProviderAuthConfigPatch(config, prepared?.configPatch).models).toMatchObject({
    mode: "replace",
    providers: { llmman: { models: [{ id: chat.id }] } },
  });
});

it("never sets up a model that is declared as not for chat", async () => {
  await withLlmman(
    { models: [{ id: "voice" }, { id: "docker.io/ai/gemma4" }] },
    async (baseUrl) => {
      const voice = { ...declaredRow, id: "voice", name: "Voice", inference: { chat: false } };
      const onlyVoice = configured(baseUrl, {
        models: [voice, { ...voice, id: "docker.io/ai/gemma4:latest" }],
      });
      await expect(setup.detect({ config: onlyVoice, env: {} })).resolves.toBeNull();
      await expect(method.run(authContext(onlyVoice))).rejects.toThrow(/no chat model/);

      const config = configured(baseUrl, { models: [voice] });
      const offered = { modelRef: "llmman/docker.io/ai/gemma4" };
      await expect(setup.detect({ config, env: {} })).resolves.toMatchObject(offered);
      await expect(method.run(authContext(config))).resolves.toMatchObject({
        defaultModel: offered.modelRef,
      });
      await expect(
        setup.prepare({ config, env: {}, modelRef: "llmman/voice" }),
      ).resolves.toBeNull();
    },
  );
});

it("does not blame a key that a redirect removed", async () => {
  const received: Array<string | undefined> = [];
  await withServer(
    (request, response) => {
      received.push(request.headers.authorization);
      response.writeHead(401).end("{}");
    },
    async (target) =>
      await withServer(
        (_request, response) => {
          response.writeHead(307, { location: `${target}/v1/models` }).end();
        },
        async (origin) => {
          const provider = {
            headers: { Authorization: "Bearer good-key" },
            request: { allowPrivateNetwork: true },
          };
          await expect(
            method.run(authContext(configured(`${origin}/v1`, provider))),
          ).rejects.toThrow(/could not be authenticated \(HTTP 401\).*carried no credential/);
        },
      ),
  );
  expect(received).toEqual([undefined]);
});

it("offers only the declared models when the config is the whole catalog", async () => {
  const listed = [chat, { id: "docker.io/ai/gemma4:latest" }, { id: "voice" }];
  await withLlmman({ models: listed }, async (baseUrl) => {
    const row = { ...declaredRow, id: "gemma4", name: "My Gemma" };
    const toConfig = (models: ModelProviderConfig["models"]) => {
      const config = configured(baseUrl, { models });
      return { ...config, models: { ...config.models, mode: "replace" as const } };
    };
    const config = toConfig([row]);
    const modelRef = "llmman/gemma4";
    await expect(setup.detect({ config, env: {} })).resolves.toMatchObject({ modelRef });
    const prepared = await setup.prepare({ config, env: {}, modelRef });
    const next = applyProviderAuthConfigPatch(config, prepared?.configPatch);
    expect(next.models?.providers?.llmman?.models).toEqual([row]);

    const gone = toConfig([{ ...row, id: "gone" }]);
    await expect(setup.detect({ config: gone, env: {} })).resolves.toBeNull();
    await expect(method.run(authContext(gone))).rejects.toThrow(
      /lists none of the chat models in models\.providers\.llmman\.models/,
    );
  });
});

it("waits for a slow listing as long as the provider's timeout allows", async () => {
  await withLlmman({ models: [chat], delayMs: 300 }, async (baseUrl) => {
    const detect = async (timeoutSeconds: number) =>
      await setup.detect({ config: configured(baseUrl, { timeoutSeconds }), env: {} });
    await expect(detect(0.05)).resolves.toBeNull();
    await expect(detect(30)).resolves.toMatchObject({ modelRef: `llmman/${chat.id}` });

    const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.timeout(50));
    const config = configured(baseUrl, { timeoutSeconds: 30 });
    await expect(setup.detectAvailability?.({ config, env: {} })).rejects.toThrow();
    limit.mockRestore();
  });
});

it("leaves an undeclared model to the saved listing and says how to refresh it", () => {
  expect(llmman.prepareDynamicModel).toBeUndefined();
  expect(
    llmman.buildUnknownModelHint?.({ provider: "llmman", modelId: chat.id, env: {} }),
  ).toContain("openclaw models list --refresh --provider llmman");
});
