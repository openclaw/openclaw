import type { IncomingHttpHeaders, RequestListener, ServerResponse } from "node:http";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createModelProviderConfig } from "../../test-support/model-provider-config.test-support.js";
import plugin from "../index.js";
import { createLmstudioEmbeddingProvider } from "./embedding-provider.js";

const warn = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/logging-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/logging-core")>();
  return {
    ...actual,
    createSubsystemLogger: (...args: Parameters<typeof actual.createSubsystemLogger>) => ({
      ...actual.createSubsystemLogger(...args),
      warn,
    }),
  };
});

const MODEL = "embedding-model";
const serverModel = { key: MODEL, type: "embedding", max_context_length: 2048 };
const requireRecord = createRequireRecord("record", "expected-label-object");
const instance = (id: string, context_length: number) => ({ id, config: { context_length } });

beforeEach(() => {
  warn.mockClear();
  vi.stubEnv("NO_PROXY", "127.0.0.1");
  vi.stubEnv("no_proxy", "127.0.0.1");
});
afterEach(() => vi.unstubAllEnvs());
function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
function createProvider(
  providerConfig: ModelProviderConfig,
  options: Omit<Partial<Parameters<typeof createLmstudioEmbeddingProvider>[0]>, "config"> = {},
) {
  return createLmstudioEmbeddingProvider({
    provider: "lmstudio",
    model: MODEL,
    fallback: "none",
    config: createModelProviderConfig({ lmstudio: providerConfig }),
    ...options,
  });
}

it.each([
  ["", ""],
  ["?tenant=provider", "?tenant=remote"],
])("isolates provider credentials by destination (%s / %s)", async (providerQuery, remoteQuery) => {
  vi.stubEnv("OPENCLAW_TEST_LMSTUDIO_LITERAL", "ambient-bait");
  vi.stubEnv("OPENCLAW_TEST_LMSTUDIO_PROVIDER", "resolved-provider-value");
  const acquireLocalService = vi.fn(async () => ({ release: vi.fn() }));

  const observedRequests: Array<{ url?: string; headers: IncomingHttpHeaders }> = [];
  const handler: RequestListener = (request, response) => {
    request.resume();
    request.once("end", () => {
      observedRequests.push({ url: request.url, headers: request.headers });
      json(response, { data: [{ index: 0, embedding: [0.25, 0.5, 0.75] }] });
    });
  };

  await withServer(handler, async (origin) => {
    const { provider } = await createProvider(
      {
        baseUrl: `${origin}/v1${providerQuery}`,
        apiKey: "provider-host-key",
        localService: { command: process.execPath },
        params: { preload: false },
        headers: {
          "X-Provider-Only": "${OPENCLAW_TEST_LMSTUDIO_PROVIDER}",
          "X-Shared": "provider-value",
        },
        models: [],
      },
      {
        acquireLocalService,
        remote: {
          baseUrl: `${origin}/v1${remoteQuery}`,
          apiKey: remoteQuery ? undefined : "synthetic-memory-key",
          headers: {
            "X-Already-Resolved": "  ${OPENCLAW_TEST_LMSTUDIO_LITERAL}  ",
            "X-Shared": "  remote-value  ",
            "X-Empty": "   ",
          },
        },
      },
    );

    expect(provider.maxInputTokens).toBeUndefined();
    const result = provider.embed("hello", { inputType: "query" });
    await expect(result).resolves.toEqual([0.25, 0.5, 0.75]);
    expect(acquireLocalService).not.toHaveBeenCalled();
    expect(observedRequests).toHaveLength(1);
    expect(observedRequests[0]?.url).toBe(`/v1/embeddings${remoteQuery}`);
    const headers = observedRequests[0]?.headers;
    expect(headers).toMatchObject({
      "x-already-resolved": "${OPENCLAW_TEST_LMSTUDIO_LITERAL}",
      "x-shared": "remote-value",
    });
    expect(headers).not.toHaveProperty("x-empty");
    if (!remoteQuery) {
      expect(headers).toHaveProperty("authorization", "Bearer synthetic-memory-key");
      expect(headers).toHaveProperty("x-provider-only", "${OPENCLAW_TEST_LMSTUDIO_PROVIDER}");
    } else {
      expect(headers).not.toHaveProperty("authorization");
      expect(headers).not.toHaveProperty("x-provider-only");
    }
  });
});

it.each([true, false])(
  "reports the failed native preload context only if JIT inference also fails (JIT success: %s)",
  async (jitSucceeds) => {
    const requests: string[] = [];
    const handler: RequestListener = (request, response) => {
      request.resume();
      request.once("end", () => {
        requests.push(request.url ?? "");
        if (request.url === "/api/v1/models") {
          json(response, {
            models: [{ ...serverModel, max_context_length: 32768, loaded_instances: [] }],
          });
        } else if (request.url === "/api/v1/models/load") {
          json(response, { error: "fixture load refused" }, 503);
        } else if (request.url === "/v1/embeddings" && jitSucceeds) {
          json(response, { data: [{ index: 0, embedding: [1, 0] }] });
        } else {
          json(response, { error: "Model is unloaded" }, 400);
        }
      });
    };
    await withServer(handler, async (origin) => {
      const { provider } = await createProvider(
        { baseUrl: `${origin}/v1`, models: [] },
        { remote: { apiKey: "fixture" } },
      );
      expect(provider.maxInputTokens).toBeUndefined();
      const result = provider.embedBatch(["synthetic note"]);
      if (jitSucceeds) {
        await expect(result).resolves.toEqual([[1, 0]]);
      } else {
        await expect(result).rejects.toThrow(
          /preload requested 32768 context tokens.*400.*Model is unloaded/s,
        );
      }
      expect(requests.slice(-2)).toEqual(["/api/v1/models/load", "/v1/embeddings"]);
    });
  },
);

it.each(["documents", "queries", "cancelled"] as const)(
  "routes %s embeddings to sufficient-context instances across eviction while holding the service lease",
  async (kind) => {
    let holdLoad = false;
    const loadStarted = createDeferred<void>();
    let loaded = true;
    let instanceNumber = 2;
    let leases = 0;
    const requests: string[] = [];
    const handler: RequestListener = (request, response) => {
      let text = "";
      request.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
      });
      request.once("end", () => {
        requests.push(request.url ?? "");
        expect(leases).toBeGreaterThan(0);
        if (request.url === "/api/v1/models") {
          const loaded_instances = loaded
            ? [instance(MODEL, 1024), instance(`${MODEL}:${instanceNumber}`, 2048)]
            : [];
          json(response, { models: [{ ...serverModel, loaded_instances }] });
        } else if (request.url === "/api/v1/models/load") {
          if (holdLoad) {
            loadStarted.resolve();
            return;
          }
          loaded = true;
          instanceNumber++;
          json(response, { status: "loaded", instance_id: `${MODEL}:${instanceNumber}` });
        } else if (request.url === "/v1/embeddings" && loaded) {
          const body = requireRecord(JSON.parse(text), "embedding request");
          if (!("model" in body) || !Array.isArray(body.input)) {
            throw new Error("Invalid embedding request");
          }
          const embedding = body.model === `${MODEL}:${instanceNumber}` ? [1, 0] : [0, 1];
          json(response, { data: body.input.map((_, index) => ({ index, embedding })) });
        } else {
          json(response, { error: "No models loaded" }, 400);
        }
      });
    };
    await withServer(handler, async (origin) => {
      const { provider, client } = await createProvider(
        {
          baseUrl: `${origin}/v1`,
          localService: { command: "/usr/bin/lms" },
          models: [
            {
              id: MODEL,
              name: "Embedding model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 0,
              contextTokens: 4096,
            },
          ],
        },
        {
          remote: { apiKey: "lmstudio-local" },
          acquireLocalService: async () => {
            leases++;
            return {
              release: () => {
                leases--;
              },
            };
          },
        },
      );
      expect(leases).toBe(0);
      expect(provider.maxInputTokens).toBe(2044);
      await expect(provider.embed("first")).resolves.toEqual([1, 0]);
      expect(requests).not.toContain("/api/v1/models/load");
      loaded = false;
      requests.length = 0;
      if (kind === "cancelled") {
        holdLoad = true;
        const activeController = new AbortController();
        const active = provider.embed("active", { signal: activeController.signal });
        await loadStarted.promise;
        const queuedController = new AbortController();
        const queued = provider.embed("queued", { signal: queuedController.signal });
        await vi.waitFor(() => expect(leases).toBe(2));
        queuedController.abort(new Error("cancelled while queued"));
        await expect(queued).rejects.toThrow("cancelled while queued");
        expect(leases).toBe(1);
        expect(requests).toEqual(["/api/v1/models", "/api/v1/models/load"]);
        const recovered = provider.embed("recovered");
        holdLoad = false;
        activeController.abort(new Error("cancelled active load"));
        await expect(active).rejects.toThrow("cancelled active load");
        await expect(recovered).resolves.toEqual([1, 0]);
        expect(requests.filter((url) => url === "/v1/embeddings")).toHaveLength(1);
      } else {
        const inputType = kind === "queries" ? "query" : "document";
        await expect(provider.embedBatch(["second", "third"], { inputType })).resolves.toEqual([
          [1, 0],
          [1, 0],
        ]);
      }
      const loadIndex = requests.indexOf("/api/v1/models/load");
      expect(loadIndex).toBeGreaterThanOrEqual(0);
      expect(loadIndex).toBeLessThan(requests.indexOf("/v1/embeddings"));
      expect([leases, provider.model, client.model]).toEqual([0, MODEL, MODEL]);
      requests.length = 0;
      await expect(provider.embedBatch([])).resolves.toEqual([]);
      expect(requests).toEqual([]);
      const aborted = AbortSignal.abort(new Error("cancelled before preload"));
      await expect(provider.embed("cancelled", { signal: aborted })).rejects.toThrow(
        "cancelled before preload",
      );
      expect(requests).toEqual([]);
      expect(leases).toBe(0);
    });
  },
);

it.each([undefined, 256, 512])(
  "keeps native requests and identity, warning once for unsupported dimensions (%s)",
  async (dimensions) => {
    const requests: Array<{ url?: string; body: unknown }> = [];
    const nativeVector = Array.from({ length: 768 }, () => 0.5);
    let listings = 0;
    const handler: RequestListener = (request, response) => {
      if (request.url === "/api/v1/models") {
        listings++;
        json(response, { models: [serverModel] });
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.once("end", () => {
        requests.push({ url: request.url, body: JSON.parse(body) });
        json(response, { data: [{ index: 0, embedding: nativeVector }] });
      });
    };
    await withServer(handler, async (origin) => {
      const adapter = capturePluginRegistration(plugin).embeddingProviders[0];
      if (!adapter) {
        throw new Error("LM Studio did not register its embedding provider");
      }
      const { provider, runtime } = await adapter.create({
        config: createModelProviderConfig({
          lmstudio: { baseUrl: `${origin}/v1`, params: { preload: false }, models: [] },
        }),
        provider: "lmstudio",
        model: MODEL,
        dimensions,
      });
      if (!provider) {
        throw new Error("expected LM Studio embedding provider");
      }
      await expect(provider.embed("query", { inputType: "query" })).resolves.toEqual(nativeVector);
      await expect(provider.embedBatch(["first document"])).resolves.toEqual([nativeVector]);
      await expect(provider.embedBatch(["second document"])).resolves.toEqual([nativeVector]);
      expect(listings).toBe(1);
      expect(requests).toEqual([
        { url: "/v1/embeddings", body: { model: MODEL, input: ["query"] } },
        { url: "/v1/embeddings", body: { model: MODEL, input: ["first document"] } },
        { url: "/v1/embeddings", body: { model: MODEL, input: ["second document"] } },
      ]);
      expect(runtime?.cacheKeyData).toEqual({
        provider: "lmstudio",
        baseUrl: `${origin}/v1`,
        model: MODEL,
        headers: [["Content-Type", "application/json"]],
      });
      if (dimensions === undefined) {
        expect(warn).not.toHaveBeenCalled();
      } else {
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          "memory.search.outputDimensionality is not supported by the lmstudio provider; using the model's native dimensions. Remove outputDimensionality to silence this warning.",
        );
      }
    });
  },
);

it.each([
  { preload: true, instanceId: false },
  { preload: false, instanceId: false },
  { preload: true, instanceId: true },
  { preload: false, instanceId: true },
])(
  "keeps embedding variants and instances separate from chat (preload=$preload, instance=$instanceId)",
  async ({ preload, instanceId }) => {
    const alias = "shared@q4_k_m";
    const requested = instanceId ? "embedding@desk" : alias;
    const sent: unknown[] = [];
    const handler: RequestListener = (request, response) => {
      if (request.url === "/api/v1/models") {
        json(response, {
          models: [
            {
              key: "chat",
              type: "llm",
              variants: [alias],
              max_context_length: 16384,
              loaded_instances: [instance("chat-instance", 16384)],
            },
            {
              ...serverModel,
              selected_variant: alias,
              loaded_instances: [instance("embedding@desk", 2048)],
            },
          ],
        });
        return;
      }
      let text = "";
      request.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
      });
      request.once("end", () => {
        sent.push([request.url, requireRecord(JSON.parse(text), "embedding request").model]);
        json(response, { data: [{ index: 0, embedding: [1, 0] }] });
      });
    };
    await withServer(handler, async (origin) => {
      const adapter = capturePluginRegistration(plugin).embeddingProviders[0];
      if (!adapter) {
        throw new Error("Missing LM Studio embedding adapter");
      }
      const { provider, runtime } = await adapter.create({
        config: createModelProviderConfig({
          lmstudio: { baseUrl: `${origin}/v1`, models: [], params: { preload } },
        }),
        provider: "lmstudio",
        model: requested,
      });
      if (!provider) {
        throw new Error("Missing LM Studio embedding provider");
      }
      expect(provider.model).toBe(MODEL);
      expect(runtime?.cacheKeyData).toMatchObject({ model: MODEL });
      expect(runtime?.indexIdentityAliases).toBeUndefined();
      if (instanceId) {
        expect(runtime).toHaveProperty("indexRebuildFrom", {
          model: requested,
          cacheKeyData: {
            provider: "lmstudio",
            baseUrl: `${origin}/v1`,
            model: requested,
            headers: [["Content-Type", "application/json"]],
          },
        });
      } else {
        expect(runtime).not.toHaveProperty("indexRebuildFrom");
      }
      await expect(provider.embed("query")).resolves.toEqual([1, 0]);
      expect(sent).toEqual([["/v1/embeddings", preload ? "embedding@desk" : MODEL]]);
    });
  },
);

it.each([
  { preload: true, target: "Desk" },
  { preload: false, target: "embedding@desk" },
  { preload: false, target: "Desk" },
])(
  "keeps the original embedding model across instance reassignment ($target, preload=$preload)",
  async ({ preload, target }) => {
    let moved = false;
    const sent: unknown[] = [];
    const handler: RequestListener = (request, response) => {
      if (request.url === "/api/v1/models") {
        json(response, {
          models: [
            {
              ...serverModel,
              key: "other",
              loaded_instances: moved ? [instance(target, 2048)] : [],
            },
            {
              ...serverModel,
              loaded_instances: [
                instance("sibling", 2048),
                ...(!moved ? [instance(target, 2048)] : []),
              ],
            },
          ],
        });
        return;
      }
      let text = "";
      request.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
      });
      request.once("end", () => {
        sent.push([request.url, requireRecord(JSON.parse(text), "native request").model]);
        json(response, { data: [{ index: 0, embedding: [1, 0] }] });
      });
    };
    await withServer(handler, async (origin) => {
      const { provider, client } = await createProvider(
        { baseUrl: `${origin}/v1`, models: [], params: { preload } },
        { model: target },
      );
      expect([provider.model, client.model]).toEqual([MODEL, MODEL]);
      await provider.embed("first");
      moved = true;
      await provider.embedBatch(["second"]);
      expect(sent).toEqual([
        ["/v1/embeddings", preload ? target : MODEL],
        ["/v1/embeddings", preload ? "sibling" : MODEL],
      ]);
    });
  },
);

it.each([false, true])(
  "keeps literal keys with preload disabled (native list available: %s)",
  async (available) => {
    const requests: string[] = [];
    const handler: RequestListener = (req, res) => {
      requests.push(req.url ?? "");
      if (req.url === "/api/v1/models") {
        json(
          res,
          available
            ? {
                models: [
                  { ...serverModel, key: "other", loaded_instances: [instance(MODEL, 2048)] },
                  serverModel,
                ],
              }
            : { error: "No native API" },
          available ? 200 : 404,
        );
        return;
      }
      req.resume();
      req.once("end", () => json(res, { data: [{ index: 0, embedding: [1, 0] }] }));
    };
    await withServer(handler, async (origin) => {
      const { provider, client, requestedInstanceId } = await createProvider({
        baseUrl: `${origin}/v1`,
        models: [],
        params: { preload: false },
      });
      expect([provider.model, client.model]).toEqual([MODEL, MODEL]);
      expect(requestedInstanceId).toBeUndefined();
      await provider.embed("query");
      expect(requests).toEqual(["/api/v1/models", "/v1/embeddings"]);
    });
  },
);
