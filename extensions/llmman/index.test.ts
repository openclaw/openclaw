import fs from "node:fs";
import http from "node:http";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  capturePluginRegistration,
  requireRegisteredProvider,
  runProviderCatalog,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { acquireTestPortBlock } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { formatLlmmanModelName } from "./setup.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:17434/v1";
const manifest = JSON.parse(
  fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
);

type StubServer = {
  baseUrl: string;
  requests: http.IncomingHttpHeaders[];
  respond: (status: number, body: string) => void;
  close: () => Promise<void>;
  release: () => Promise<void>;
};

async function startStubServer(
  models: Array<string | Record<string, unknown>>,
): Promise<StubServer> {
  const requests: http.IncomingHttpHeaders[] = [];
  let status = 200;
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
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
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
    close: async () => {
      if (server.listening) {
        await server[Symbol.asyncDispose]();
      }
    },
    release: claim.release,
  };
}

const provider = () =>
  requireRegisteredProvider(capturePluginRegistration(plugin).providers, "llmman");

function catalog(config: OpenClawConfig, key: string | undefined, env: NodeJS.ProcessEnv = {}) {
  return runProviderCatalog({
    provider: provider(),
    config,
    env,
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    resolveProviderAuth: () => ({
      apiKey: key,
      discoveryApiKey: key,
      mode: "api_key",
      source: "profile",
      ...(key ? { profileId: "llmman:manual" } : {}),
    }),
  });
}

function wildcardConfig(baseUrl: string, headers?: ModelProviderConfig["headers"]): OpenClawConfig {
  return {
    agents: { defaults: { models: { "llmman/*": {} } } },
    models: {
      providers: {
        llmman: { baseUrl, headers, api: "openai-completions", models: [] },
      },
    },
  };
}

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

it("declares app-guided API-key and local-server choices and local pricing", () => {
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
    expect.objectContaining({
      provider: "llmman",
      method: "local",
      choiceId: "llmman-local",
      appGuidedDiscovery: true,
      groupId: "llmman",
      groupLabel: "llmman",
    }),
  ]);
});

it("registers one provider whose methods match the manifest choices", () => {
  const registered = provider();
  expect(registered).toMatchObject({
    id: "llmman",
    label: "llmman server",
    envVars: ["LLMMAN_API_KEY"],
  });
  expect(registered.auth.map((method) => method.id)).toEqual(["api-key", "local"]);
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
    "X-Tenant": { source: "env", provider: "default", id: "LLMMAN_TEST_TENANT" },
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
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  await expect(catalog({}, undefined)).resolves.toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});
