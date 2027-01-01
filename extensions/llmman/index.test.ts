import fs from "node:fs";
import http from "node:http";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ProviderAuthContext, ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import {
  capturePluginRegistration,
  createNonExitingRuntimeEnv,
  createTestWizardPrompter,
  requireRegisteredProvider,
  runProviderCatalog,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { acquireTestPortBlock } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin, { formatLlmmanModelName } from "./index.js";

const loadCatalog = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/agent-runtime").loadPreparedModelCatalog>(),
);
const loadAuthStore = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/agent-runtime").ensureAuthProfileStoreAsync>(),
);
vi.mock("openclaw/plugin-sdk/agent-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-runtime")>()),
  ensureAuthProfileStoreAsync: loadAuthStore,
  loadPreparedModelCatalog: loadCatalog,
}));
const resolveKey = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/provider-auth-runtime").resolveApiKeyForProvider>(),
);
vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>()),
  resolveApiKeyForProvider: resolveKey,
}));

const DEFAULT_BASE_URL = "http://127.0.0.1:17434/v1";
const manifest = JSON.parse(
  fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
);

type StubServer = {
  baseUrl: string;
  requests: http.IncomingHttpHeaders[];
  respond: (status: number, body: string) => void;
  delay: (ms: number) => void;
  close: () => Promise<void>;
  release: () => Promise<void>;
};

async function startStubServer(
  models: Array<string | Record<string, unknown>>,
): Promise<StubServer> {
  const requests: http.IncomingHttpHeaders[] = [];
  let status = 200;
  let delayMs = 0;
  let body = JSON.stringify({
    object: "list",
    data: models.map((row) => ({
      object: "model",
      ...(typeof row === "string" ? { id: row } : row),
    })),
  });
  const server = http.createServer((req, res) => {
    requests.push(req.headers);
    if (req.url !== "/v1/models") {
      res.writeHead(404).end();
      return;
    }
    setTimeout(() => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    }, delayMs);
  });
  const claim = await acquireTestPortBlock({ offsets: [0] });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(claim.port, "127.0.0.1", resolve);
    });
  } catch (error) {
    await claim.release();
    throw error;
  }
  return {
    baseUrl: `http://127.0.0.1:${claim.port}/v1`,
    requests,
    respond: (nextStatus, nextBody) => {
      status = nextStatus;
      body = nextBody;
    },
    delay: (ms) => {
      delayMs = ms;
    },
    close: async () => {
      if (server.listening) {
        await server[Symbol.asyncDispose]();
      }
    },
    release: claim.release,
  };
}

const provider = (config: OpenClawConfig = {}) =>
  requireRegisteredProvider(
    capturePluginRegistration({ config, register: (api) => plugin.register(api) }).providers,
    "llmman",
  );

function catalog(config: OpenClawConfig, key: string | undefined, env: NodeJS.ProcessEnv = {}) {
  return runProviderCatalog({
    provider: provider(),
    config,
    env,
    resolveProviderApiKey: () => ({
      apiKey: key,
      discoveryApiKey: key,
      ...(key ? { profileId: "llmman:manual" } : {}),
    }),
    resolveProviderAuth: () => ({ apiKey: key, mode: "api_key", source: "profile" }),
  });
}

function wildcardConfig(
  baseUrl: string,
  entry: Partial<ModelProviderConfig> = {},
  id = "llmman",
): OpenClawConfig {
  return {
    agents: { defaults: { models: { "llmman/*": {} } } },
    ...connection({ baseUrl, api: "openai-completions", ...entry }, id),
  };
}

function connection(
  entry: Partial<ModelProviderConfig> & { baseUrl: string },
  id = "llmman",
): OpenClawConfig {
  return { models: { providers: { [id]: { models: [], ...entry } } } };
}

function declaredModel(
  id: string,
  fields: Partial<ModelProviderConfig["models"][number]> = {},
): ModelProviderConfig["models"][number] {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens: 8192,
    ...fields,
  };
}

function setup(config: OpenClawConfig, options: Partial<ProviderAuthContext> = {}) {
  return provider().auth[0]!.run({
    config,
    env: {},
    opts: { llmmanApiKey: "llmman-local" },
    prompter: createTestWizardPrompter(),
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
    ...options,
  });
}

function scriptedSetup(config: OpenClawConfig, agentDir?: string) {
  return provider().auth[0]!.runNonInteractive!({
    authChoice: "llmman-api-key",
    config,
    baseConfig: config,
    agentDir,
    opts: {},
    runtime: createNonExitingRuntimeEnv(),
    resolveApiKey: async () => ({ key: "llmman-local", source: "profile" }),
    toApiKeyCredential: () => null,
  });
}

function firstTurnModel(
  config: OpenClawConfig,
  modelId = "qwen3.8",
  known: ProviderRuntimeModel[] = [],
  authProfileId?: string,
) {
  return provider().prepareDynamicModel!({
    config,
    agentDir: "/agents/worker",
    provider: "llmman",
    modelId,
    authProfileId,
    modelRegistry: {
      getAll: () => known,
      getAvailable: () => known,
      find: () => undefined,
      hasConfiguredAuth: () => true,
    },
  });
}

function stubDefaultServer(models: Array<Record<string, unknown>>) {
  const fetchSpy = vi.fn(async (_input: RequestInfo | URL) => Response.json({ data: models }));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

const starter = async (config: OpenClawConfig, options?: Partial<ProviderAuthContext>) =>
  (await setup(config, options)).defaultModel;

const servers: StubServer[] = [];
async function stub(models: Array<string | Record<string, unknown>>) {
  const server = await startStubServer(models);
  servers.push(server);
  return server;
}

beforeEach(async () => {
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "development");
  const { clearLiveCatalogCacheForTests } =
    await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
  clearLiveCatalogCacheForTests();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } finally {
      await server.release();
    }
  }
});

it("declares an app-guided API-key choice and local pricing", () => {
  expect(manifest.nonSecretAuthMarkers).toBeUndefined();
  expect(manifest).toMatchObject({
    id: "llmman",
    providers: ["llmman"],
    modelPricing: { providers: { llmman: { external: false } } },
    modelCatalog: { discovery: { llmman: "refreshable" } },
    setup: { providers: [{ id: "llmman", envVars: ["LLMMAN_API_KEY"] }] },
  });
  expect(manifest.providerAuthChoices).toEqual([
    expect.objectContaining({
      provider: "llmman",
      method: "api-key",
      choiceId: "llmman-api-key",
      appGuidedSecret: true,
      choiceLabel: "llmman",
      groupId: "llmman",
      groupLabel: "llmman",
    }),
  ]);
});

it("registers one provider whose API-key method matches the manifest choice", () => {
  const registered = provider();
  expect(registered).toMatchObject({
    id: "llmman",
    label: "llmman server",
    envVars: ["LLMMAN_API_KEY"],
  });
  const [choice] = manifest.providerAuthChoices;
  expect(registered.auth).toMatchObject([
    {
      id: choice.method,
      label: choice.choiceLabel,
      hint: choice.choiceHint,
      kind: "api_key",
      wizard: {
        choiceId: choice.choiceId,
        choiceLabel: choice.choiceLabel,
        choiceHint: choice.choiceHint,
        groupId: choice.groupId,
        groupLabel: choice.groupLabel,
        groupHint: choice.groupHint,
        methodId: choice.method,
      },
    },
  ]);
  expect(registered.catalog?.order).toBe("late");
});

it("discovers models, keeping their ids and shortening only the display names", async () => {
  const server = await stub(["docker.io/ai/gemma4:latest", "hf.co/unsloth/Qwen3.5-0.8B-GGUF"]);
  const result = await catalog(wildcardConfig(`${server.baseUrl}/`), "llmman-local");
  expect(result).toMatchObject({
    provider: { baseUrl: server.baseUrl, api: "openai-completions", apiKey: "llmman-local" },
  });
  const models = result && "provider" in result ? result.provider.models : [];
  expect(models.map((model) => [model.id, model.name])).toEqual([
    ["docker.io/ai/gemma4:latest", "gemma4"],
    ["hf.co/unsloth/Qwen3.5-0.8B-GGUF", "hf.co/unsloth/Qwen3.5-0.8B-GGUF"],
  ]);
});

it("sizes a model by the trained context llmman reports", async () => {
  const server = await stub([
    { id: "explicit", contextWindow: 8192, meta: { n_ctx_train: 65536 } },
    { id: "qwen3.8", meta: { n_ctx: 32768, n_ctx_train: 262144 } },
    { id: "trained-only", context_window: null, meta: { n_ctx_train: 65536 } },
  ]);
  const result = await catalog(wildcardConfig(server.baseUrl), "llmman-local");
  const models = result && "provider" in result ? result.provider.models : [];
  expect(models).toMatchObject([
    { id: "explicit", contextWindow: 8192 },
    { id: "qwen3.8", contextWindow: 262144 },
    { id: "trained-only", contextWindow: 65536 },
  ]);
});

it("keeps the served context on the rows of a config without its own entry", async () => {
  stubDefaultServer([{ id: "qwen3.8", meta: { n_ctx: 32768, n_ctx_train: 262144 } }]);
  const rows = async (config: OpenClawConfig) => {
    const result = await catalog(config, "llmman-local");
    return result && "provider" in result ? result.provider.models : [];
  };
  const [row] = await rows({});
  expect(row).toMatchObject({ contextWindow: 262144, contextTokens: 32768 });
  const [merged] = await rows(wildcardConfig(DEFAULT_BASE_URL));
  expect(merged).toMatchObject({ contextWindow: 262144 });
  expect(merged).not.toHaveProperty("contextTokens");
});

it.each([
  ["docker.io/ai/gemma4:latest", "gemma4"],
  ["docker.io/ai/qwen3.8:27b", "qwen3.8:27b"],
  ["docker.io/alternate-ai-place/gemma4", "alternate-ai-place/gemma4"],
  ["registry.example.com/ai/gemma4:latest", "registry.example.com/ai/gemma4"],
  ["registry.example.com/ai/gemma4:7b", "registry.example.com/ai/gemma4:7b"],
  ["ai/gemma4", "ai/gemma4"],
  ["docker.io/ai/", "ai/"],
  [":latest", ":latest"],
])("formats model reference %s as %s", (id, name) => {
  expect(formatLlmmanModelName(id)).toBe(name);
});

it("sends the saved bearer and configured headers during discovery", async () => {
  const local = await stub(["qwen3.8"]);
  await catalog(wildcardConfig(local.baseUrl), "llmman-local");
  expect(local.requests).toMatchObject([{ authorization: "Bearer llmman-local" }]);

  const remote = await stub(["qwen3.8"]);
  const config = wildcardConfig(remote.baseUrl, {
    headers: { "X-Tenant": { source: "env", provider: "default", id: "LLMMAN_TEST_TENANT" } },
  });
  await catalog(config, "synthetic-remote-key", { LLMMAN_TEST_TENANT: "example-tenant" });
  expect(remote.requests).toMatchObject([
    { authorization: "Bearer synthetic-remote-key", "x-tenant": "example-tenant" },
  ]);
});

it("discovers at the default local address when nothing is configured", async () => {
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      requested.push(String(input instanceof Request ? input.url : input));
      return Response.json({ data: [{ id: "docker.io/ai/qwen3.8:latest", object: "model" }] });
    }),
  );
  const result = await catalog({}, "llmman-local");
  expect(requested).toEqual([`${DEFAULT_BASE_URL}/models`]);
  expect(result).toMatchObject({
    provider: {
      baseUrl: DEFAULT_BASE_URL,
      api: "openai-completions",
      apiKey: "llmman-local",
      models: [{ id: "docker.io/ai/qwen3.8:latest" }],
    },
  });
});

it.each(["llmman", "LLMMAN"])(
  "asks the server of an existing %s entry only with llmman/*",
  async (id) => {
    const server = await stub(["qwen3.8"]);
    await expect(
      catalog(connection({ baseUrl: server.baseUrl }, id), "example-key"),
    ).resolves.toBeNull();
    await expect(starter(connection({ baseUrl: server.baseUrl }, id))).resolves.toBeUndefined();
    expect(server.requests).toEqual([]);
    const config = wildcardConfig(server.baseUrl, { headers: { "X-Tenant": "example" } }, id);
    await expect(catalog(config, "example-key")).resolves.toMatchObject({
      provider: { baseUrl: server.baseUrl, models: [{ id: "qwen3.8" }] },
    });
    await expect(starter(config)).resolves.toBe("llmman/qwen3.8");
    expect(server.requests).toMatchObject([
      { authorization: "Bearer example-key" },
      { authorization: "Bearer llmman-local", "x-tenant": "example" },
    ]);
  },
);

it("starts with a chat model that the model policy allows", async () => {
  const fetchSpy = stubDefaultServer([{ id: "gemma4" }, { id: "qwen3.8" }]);
  const withPolicy = (...allow: string[]) =>
    starter({ agents: { defaults: { modelPolicy: { allow } } } });
  await expect(starter({})).resolves.toBe("llmman/gemma4");
  await expect(withPolicy("llmman/qwen3.8")).resolves.toBe("llmman/qwen3.8");
  await expect(withPolicy("openai/*")).resolves.toBeUndefined();
  expect(fetchSpy).toHaveBeenCalledTimes(3);
  stubDefaultServer([{ id: "qwen3-embedding" }, { id: "vectors", type: "embedding" }]);
  await expect(starter({})).resolves.toBeUndefined();
});

it("starts beside other models that the config lists", async () => {
  stubDefaultServer([{ id: "qwen3.8" }]);
  await expect(
    starter({ agents: { defaults: { models: { "openai/gpt-5.5": {} } } } }),
  ).resolves.toBe("llmman/qwen3.8");
});

it("follows the model policy of the agent that is being set up", async () => {
  stubDefaultServer([{ id: "gemma4" }, { id: "qwen3.8" }]);
  const config: OpenClawConfig = {
    agents: {
      defaults: { modelPolicy: { allow: ["openai/*"] } },
      entries: {
        main: {},
        worker: { agentDir: "/agents/worker", modelPolicy: { allow: ["llmman/qwen3.8"] } },
      },
    },
  };
  await expect(starter(config, { agentDir: "/agents/worker" })).resolves.toBe("llmman/qwen3.8");
  await expect(starter(config)).resolves.toBeUndefined();
  await expect(starter(config, { agentDir: "/agents/staging" })).resolves.toBeUndefined();
  const only: OpenClawConfig = {
    agents: { entries: { solo: { modelPolicy: { allow: ["llmman/qwen3.8"] } } } },
  };
  await expect(starter(only, { agentDir: "/agents/staging" })).resolves.toBe("llmman/qwen3.8");

  const scripted = await scriptedSetup(config, "/agents/worker");
  expect(scripted?.agents?.defaults?.model).toEqual({ primary: "llmman/qwen3.8" });
  await expect(scriptedSetup(config)).resolves.not.toHaveProperty("agents.defaults.model");
});

it("starts only with a model that has room for an agent", async () => {
  const meta = { n_ctx_train: 262144 };
  const server = await stub([
    { id: "gemma4", meta: { ...meta, n_ctx: 16383 } },
    { id: "gemma4:tiny", meta: { n_ctx_train: 8192 } },
    { id: "qwen3.8", meta: { ...meta, n_ctx: 16384 } },
  ]);
  const config = wildcardConfig(server.baseUrl);
  await expect(starter(config)).resolves.toBe("llmman/qwen3.8");
  server.respond(200, JSON.stringify({ data: [{ id: "gemma4", meta: { n_ctx: 4096 } }] }));
  await expect(starter(config)).resolves.toBeUndefined();
  server.respond(200, JSON.stringify({ data: [{ id: "unknown-limit" }] }));
  await expect(starter(config)).resolves.toBe("llmman/unknown-limit");
});

it("starts with a declared or a listed model when the config has both", async () => {
  const server = await stub([
    { id: "gemma4", meta: { n_ctx: 32768 } },
    { id: "qwen3.8", meta: { n_ctx: 32768 } },
  ]);
  const withDeclared = (...models: ModelProviderConfig["models"]) =>
    wildcardConfig(server.baseUrl, { models });
  const small = { contextTokens: 8192 };
  await expect(starter(withDeclared(declaredModel("small", small)))).resolves.toBe("llmman/gemma4");
  await expect(starter(withDeclared(declaredModel("gemma4", small)))).resolves.toBe(
    "llmman/qwen3.8",
  );
  server.respond(200, '{"data":[{"id":"gemma4","meta":{"n_ctx":4096}}]}');
  await expect(starter(withDeclared(declaredModel("gemma4")))).resolves.toBeUndefined();
  await expect(
    starter(withDeclared(declaredModel("gemma4", { baseUrl: "http://gpu.example:17434/v1" }))),
  ).resolves.toBe("llmman/gemma4");
  server.respond(200, '{"data":[{"id":"qwen3-embedding"}]}');
  await expect(starter(withDeclared(declaredModel("qwen3-embedding")))).resolves.toBeUndefined();
  server.respond(503, "{}");
  await expect(starter(withDeclared(declaredModel("gemma4")))).resolves.toBe("llmman/gemma4");
});

it("applies the served limit to a declared model on the route of the listing", async () => {
  const server = await stub([{ id: "gemma4", meta: { n_ctx: 4096 } }]);
  const origin = server.baseUrl.slice(0, -"/v1".length);
  const withRoute = (route: Partial<ModelProviderConfig["models"][number]>) =>
    starter(wildcardConfig(server.baseUrl, { models: [declaredModel("gemma4", route)] }));
  for (const route of [
    { baseUrl: server.baseUrl },
    { baseUrl: ` ${origin.replace("http:", "HTTP:")}/v1/ ` },
    { baseUrl: server.baseUrl, api: "openai-completions" as const },
  ]) {
    await expect(withRoute(route)).resolves.toBeUndefined();
  }
  for (const route of [
    { baseUrl: "http://gpu.example:17434/v1" },
    { api: "openai-responses" as const },
    { baseUrl: `${origin}/v1/other` },
  ]) {
    await expect(withRoute(route)).resolves.toBe("llmman/gemma4");
  }
  const otherApi = { api: "openai-responses" as const, models: [declaredModel("gemma4")] };
  await expect(starter(wildcardConfig(server.baseUrl, otherApi))).resolves.toBe("llmman/gemma4");
});

it("starts with a listed model before one that only the config declares", async () => {
  const server = await stub(["qwen3.8"]);
  const withDeclared = (route: Partial<ModelProviderConfig["models"][number]> = {}) =>
    starter(wildcardConfig(server.baseUrl, { models: [declaredModel("gemma4", route)] }));
  await expect(withDeclared()).resolves.toBe("llmman/qwen3.8");
  await expect(
    starter(connection({ baseUrl: server.baseUrl, models: [declaredModel("gemma4")] })),
  ).resolves.toBe("llmman/gemma4");
  await expect(withDeclared({ baseUrl: "http://gpu.example:17434/v1" })).resolves.toBe(
    "llmman/gemma4",
  );
  server.respond(200, '{"data":[{"id":"qwen3.8","meta":{"n_ctx":4096}}]}');
  await expect(withDeclared()).resolves.toBe("llmman/gemma4");
  server.respond(503, "{}");
  await expect(withDeclared()).resolves.toBe("llmman/gemma4");
});

it("asks no server for a config that replaces the catalog", async () => {
  const fetchSpy = stubDefaultServer([{ id: "gemma4" }]);
  const config = wildcardConfig(DEFAULT_BASE_URL, {
    models: [declaredModel("small", { contextTokens: 8192 }), declaredModel("qwen3.8")],
  });
  config.models!.mode = "replace";
  await expect(starter(config)).resolves.toBe("llmman/qwen3.8");
  await expect(starter({ models: { mode: "replace" } })).resolves.toBeUndefined();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("saves a credential-only sign-in without asking the server", async () => {
  const fetchSpy = stubDefaultServer([{ id: "qwen3.8" }]);
  const result = await setup({}, { credentialOnly: true });
  expect(result.profiles).toMatchObject([{ credential: { type: "api_key", provider: "llmman" } }]);
  expect(result.defaultModel).toBeUndefined();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it.each([
  [0.05, undefined],
  [30, "llmman/qwen3.8"],
])("setup waits %s seconds for a listing when the config says so", async (seconds, model) => {
  const server = await stub(["qwen3.8"]);
  server.delay(300);
  const config = wildcardConfig(server.baseUrl, { timeoutSeconds: seconds });
  await expect(starter(config)).resolves.toBe(model);
  await expect(catalog(config, "llmman-local")).resolves.toMatchObject({
    outcomes: [{ status: "ready" }],
  });
});

it("writes no connection: only the sign-in and the default model", async () => {
  stubDefaultServer([{ id: "qwen3.8" }]);
  const result = await setup({ gateway: { port: 18789 } });
  expect(result.defaultModel).toBe("llmman/qwen3.8");
  expect(result.configPatch).toBeUndefined();
  await expect(scriptedSetup({})).resolves.not.toHaveProperty("models");
});

it("prepares a first turn from the catalog and lists only when that lacks the model", async () => {
  const entry: ModelCatalogEntry = {
    id: "qwen3-embedding",
    name: "qwen3-embedding",
    provider: "llmman",
    api: "openai-completions",
    baseUrl: DEFAULT_BASE_URL,
    contextWindow: 262144,
    contextTokens: 32768,
    input: ["text", "image", "document"],
  };
  const calls: unknown[] = [];
  let saved: ModelCatalogEntry[] = [];
  loadCatalog.mockImplementation(async (params) => {
    calls.push(params);
    if (params?.refreshFullCatalog) {
      saved = [{ ...entry, provider: "openai" }, entry];
    }
    return saved;
  });
  const scope = { agentDir: "/agents/worker", providerDiscoveryProviderIds: ["llmman"] };
  const read = { ...scope, readOnly: true };
  const refresh = { ...scope, refreshFullCatalog: "wait", persistOfflineRefresh: true };

  const model = await firstTurnModel({}, entry.id);
  expect(model).toMatchObject({
    provider: "llmman",
    id: entry.id,
    api: "openai-completions",
    baseUrl: DEFAULT_BASE_URL,
    contextWindow: 262144,
    contextTokens: 32768,
    maxTokens: expect.any(Number),
    input: ["text", "image"],
  });
  expect(model).not.toHaveProperty("inference");
  expect(calls).toMatchObject([read, refresh]);
  await expect(firstTurnModel({}, entry.id)).resolves.toEqual(model);
  expect(calls).toMatchObject([read, refresh, read]);
  await expect(firstTurnModel({}, "unlisted")).resolves.toBeUndefined();

  saved = [];
  const older = { ...model!, id: "older" };
  await expect(firstTurnModel({}, entry.id, [older])).resolves.toEqual(model);

  calls.length = 0;
  await expect(firstTurnModel({ models: { mode: "replace" } })).resolves.toBeUndefined();
  for (const id of ["llmman", "LLMMAN"]) {
    await expect(
      firstTurnModel(connection({ baseUrl: "http://gpu.example:17434/v1" }, id)),
    ).resolves.toBeUndefined();
  }
  expect(calls).toEqual([]);
  await firstTurnModel({}, entry.id, [{ ...model!, provider: "openai" }]);
  expect(calls).toMatchObject([read]);
});

it("asks the server itself only for a sign-in that the catalog cannot use", async () => {
  const fetchSpy = stubDefaultServer([{ id: "qwen3.8", meta: { n_ctx: 32768 } }]);
  const credential = { type: "api_key" as const, provider: "llmman", key: "example-key" };
  const staged = { replacement: false, modelRef: "llmman/qwen3.8", configJson: "{}" };
  loadAuthStore.mockResolvedValue({
    version: 1,
    profiles: {
      "llmman:default": credential,
      "llmman:setup-example": { ...credential, setup: staged },
    },
  });
  loadCatalog.mockResolvedValue([]);
  resolveKey.mockResolvedValue({ apiKey: "example-key", source: "profile", mode: "api-key" });
  const check = (profileId?: string, modelId = "qwen3.8") =>
    firstTurnModel({}, modelId, [], profileId);
  await expect(check()).resolves.toBeUndefined();
  await expect(check("llmman:default")).resolves.toBeUndefined();
  expect(fetchSpy).not.toHaveBeenCalled();
  const listed = {
    provider: "llmman",
    id: "qwen3.8",
    baseUrl: DEFAULT_BASE_URL,
    contextTokens: 32768,
  };
  await expect(check("llmman:setup-example")).resolves.toMatchObject(listed);
  expect(resolveKey).toHaveBeenLastCalledWith(
    expect.objectContaining({ profileId: "llmman:setup-example", lockedProfile: true }),
  );
  await expect(check("llmman:setup-example", "unlisted")).resolves.toBeUndefined();

  loadCatalog.mockRejectedValue(new Error("the Gateway has not published this config"));
  await expect(check()).resolves.toBeUndefined();
  await expect(check("llmman:default")).resolves.toMatchObject(listed);
  resolveKey.mockRejectedValue(new Error("no key"));
  await expect(check("llmman:default")).resolves.toBeUndefined();
});

it("refreshes the catalog with the sign-in of the turn", async () => {
  loadAuthStore.mockResolvedValue({ version: 1, profiles: {} });
  loadCatalog.mockResolvedValue([]);
  resolveKey.mockResolvedValue({ apiKey: "example-key", source: "profile", mode: "api-key" });
  const refreshKey = async (profileId?: string) => {
    await firstTurnModel({}, "qwen3.8", [], profileId);
    return (loadCatalog.mock.lastCall?.[0]?.env ?? process.env).LLMMAN_API_KEY;
  };
  vi.stubEnv("LLMMAN_API_KEY", "other-key");
  await expect(refreshKey()).resolves.toBe("other-key");
  await expect(refreshKey("llmman:default")).resolves.toBe("example-key");
  vi.stubEnv("LLMMAN_API_KEY", undefined);
  await expect(refreshKey("llmman:default")).resolves.toBeUndefined();
});

it("leaves the turns of a config with its own llmman entry to core", () => {
  expect(provider().prepareDynamicModel).toBeDefined();
  expect(
    provider().buildUnknownModelHint?.({ provider: "llmman", modelId: "qwen3.8", env: {} }),
  ).toContain("openclaw models list --refresh --provider llmman");
  for (const id of ["llmman", "LLMMAN"]) {
    const config = connection({ baseUrl: "http://gpu.example:17434/v1" }, id);
    expect(provider(config)).not.toHaveProperty("prepareDynamicModel");
    expect(provider(config)).not.toHaveProperty("buildUnknownModelHint");
  }
});

it.each([
  [undefined, "llmman/qwen3.8"],
  ["openai/gpt-5.5", "openai/gpt-5.5"],
])("scripted setup turns default model %s into %s", async (primary, expected) => {
  stubDefaultServer([{ id: "qwen3.8" }]);
  const next = await scriptedSetup({
    agents: { defaults: primary ? { model: { primary } } : {} },
  });
  expect(next?.agents?.defaults?.model).toEqual({ primary: expected });
});

it("tells guided setup what to do when there is no model to start with", async () => {
  const server = await stub(["qwen3.8"]);
  const config = wildcardConfig(server.baseUrl);
  await expect(setup(config, { selectSetupModel: true })).resolves.toMatchObject({
    defaultModel: "llmman/qwen3.8",
  });
  for (const [status, body] of [
    [200, '{"data":[]}'],
    [401, "{}"],
  ] as const) {
    server.respond(status, body);
    await expect(setup(config, { selectSetupModel: true })).resolves.toEqual({
      profiles: [],
      setupError: expect.stringContaining("llmman has no model that setup can use"),
    });
  }
  await expect(
    setup(config, { selectSetupModel: true, signal: AbortSignal.abort() }),
  ).rejects.toThrow("aborted");
});

it("leaves a documented manual config alone: no discovery, nothing merged", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  const manual: OpenClawConfig = {
    agents: { defaults: { model: { primary: "llmman/qwen3.8" } } },
    models: {
      mode: "merge",
      providers: {
        llmman: {
          baseUrl: "http://gpu-box.local:17434/v1",
          apiKey: "${LLMMAN_API_KEY}",
          api: "openai-completions",
          timeoutSeconds: 300,
          models: [
            {
              id: "qwen3.8",
              name: "Qwen3.8 (llmman)",
              reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 65536,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
  };
  const before = structuredClone(manual);
  await expect(catalog(manual, "llmman-local")).resolves.toBeNull();
  expect(manual).toEqual(before);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("distinguishes failed refreshes from successful empty listings and recovers", async () => {
  const server = await stub(["docker.io/ai/gemma4:latest"]);
  const config = wildcardConfig(server.baseUrl);
  const identity = { provider: "llmman", profileId: "llmman:manual" };
  const refresh = () => catalog(config, "llmman-local");
  await expect(refresh()).resolves.toMatchObject({
    provider: { models: [{ id: "docker.io/ai/gemma4:latest", name: "gemma4" }] },
    outcomes: [{ ...identity, status: "ready" }],
  });

  for (const [status, body, outcome] of [
    [503, "{}", { status: "unavailable" }],
    [401, "{}", { status: "auth-rejected", rejectionScope: "catalog" }],
    [403, "{}", { status: "auth-rejected", rejectionScope: "catalog" }],
    [200, "not JSON", { status: "unavailable" }],
    [200, "{}", { status: "unavailable" }],
  ] as const) {
    server.respond(status, body);
    await expect(refresh()).resolves.toEqual({
      providers: {},
      outcomes: [{ ...identity, ...outcome }],
    });
  }

  server.respond(200, '{"data":[]}');
  await expect(refresh()).resolves.toMatchObject({
    provider: { models: [] },
    outcomes: [{ ...identity, status: "ready" }],
  });
  server.respond(200, '{"data":[{"id":"qwen3.8"}]}');
  await expect(refresh()).resolves.toMatchObject({
    provider: { models: [{ id: "qwen3.8" }] },
    outcomes: [{ ...identity, status: "ready" }],
  });

  await server.close();
  await expect(refresh()).resolves.toEqual({
    providers: {},
    outcomes: [{ ...identity, status: "unavailable" }],
  });
});

it("stays off without a credential", async () => {
  await expect(catalog({}, undefined)).resolves.toBeNull();
});
