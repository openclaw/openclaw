import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  clearEmbeddingProviders,
  listRegisteredEmbeddingProviders,
  restoreRegisteredEmbeddingProviders,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../../test-support/hanging-loopback-server.js";
import { createEmbeddingProvider, resolveEmbeddingProviderIndexIdentity } from "./embeddings.js";
import type { IndexedMemoryChunk } from "./manager-chunk-writer.js";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import { MemoryManagerEmbeddingOps } from "./manager-embedding-ops.js";
import type { MemoryIndexWorkItem, MemorySemanticProviderGeneration } from "./manager-sync-base.js";

type CapturedRequest = {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
  rawBody: string;
};

type TestServer = {
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
};

const servers: TestServer[] = [];
const directories = useAutoCleanupTempDirTracker(afterAll);
let transportDatabase: MemoryIndexDatabase;
beforeAll(async () => {
  transportDatabase = await MemoryIndexDatabase.openShadow(
    path.join(directories.make("embedding-transport-index-"), "index.sqlite"),
    false,
  );
  await transportDatabase.admitSchema({
    cacheEnabled: false,
    ftsEnabled: false,
    ftsTokenizer: "unicode61",
  });
});
afterAll(() => transportDatabase.closeShadow());
let registeredEmbeddingProvidersSnapshot: ReturnType<typeof listRegisteredEmbeddingProviders>;

async function startEmbeddingServer(options?: {
  reject?: (inputCount: number) => { status: number; body: string } | undefined;
  authorization?: string;
}): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const rawBody = await readText(req);
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        requests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
          rawBody,
        });
        if (options?.authorization && req.headers.authorization !== options.authorization) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid fixture credential" } }));
          return;
        }
        const input = body.input;
        const texts = Array.isArray(input) ? input : [input];
        const rejection = options?.reject?.(texts.length);
        if (rejection) {
          res.writeHead(rejection.status, { "content-type": "application/json" });
          res.end(rejection.body);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: texts.map((text, index) => ({
              object: "embedding",
              embedding: [String(text).length, index + 0.5, 3],
              index,
            })),
            model: body.model,
          }),
        );
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    })();
  });

  const port = await listenOnLoopback(server);
  const testServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  servers.push(testServer);
  return testServer;
}

function createQianfanConfig(baseUrl: string): OpenClawConfig {
  return {
    plugins: { allow: ["qianfan"], entries: { qianfan: { enabled: true } } },
    models: {
      providers: {
        qianfan: { api: "openai-completions", baseUrl, models: [] },
      },
    },
  };
}

function createMemoryEmbeddingOptions(overrides?: {
  provider?: string;
  model?: string;
  baseUrl?: string;
  outputDimensionality?: number;
}) {
  return {
    config: {
      plugins: {
        enabled: false,
      },
    } as OpenClawConfig,
    agentDir: "/tmp/openclaw-agent",
    provider: overrides?.provider ?? "openai-compatible",
    fallback: "none",
    model: overrides?.model ?? "text-embedding-bge-m3",
    inputType: "default",
    queryInputType: "query",
    documentInputType: "document",
    remote: {
      baseUrl: overrides?.baseUrl,
      apiKey: "fixture-token",
      headers: {
        Authorization: "Bearer destination-header",
        "x-api-key": "hidden",
        "x-deployment": "tenant-a",
      },
    },
    outputDimensionality: overrides?.outputDimensionality ?? 3,
  };
}

beforeEach(() => {
  registeredEmbeddingProvidersSnapshot = listRegisteredEmbeddingProviders();
  clearEmbeddingProviders();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const pendingServers = servers.splice(0);
  await Promise.all(pendingServers.map((server) => server.close()));
  restoreRegisteredEmbeddingProviders(registeredEmbeddingProvidersSnapshot);
});

describe("memory-core generic embedding provider contract", () => {
  it.each([
    ["box/org/embed", "org/embed"],
    ["openai-compatible/org/embed", "org/embed"],
    ["org/embed", "org/embed"],
    ["box/box/embed", "box/embed"],
  ])("predicts the wire model for %s before opening the index", async (model, expected) => {
    const { baseUrl, requests } = await startEmbeddingServer();
    const options = createMemoryEmbeddingOptions({ baseUrl, provider: "box", model });
    options.config.models = {
      providers: { box: { api: "openai-completions", baseUrl, models: [] } },
    };
    const cold = resolveEmbeddingProviderIndexIdentity(options);
    expect(requests).toHaveLength(0);
    const { provider, runtime } = await createEmbeddingProvider(options);
    await provider?.embedBatch(["document"], { inputType: "document" });
    expect(requests[0]?.body.model).toBe(expected);
    expect(provider?.model).toBe(expected);
    expect(runtime?.cacheKeyData).toMatchObject({ provider: "box", baseUrl, model: expected });
    expect(cold?.provider).toEqual({ id: "openai-compatible", model: expected });
    expect(cold?.cacheKeyData).toBeUndefined();
  });

  it("uses the core OpenAI-compatible provider through the generic registry", async () => {
    const server = await startEmbeddingServer();

    expect(listRegisteredEmbeddingProviders()).toMatchObject([
      {
        ownerPluginId: "core",
        adapter: { id: "openai-compatible" },
      },
    ]);

    const result = await createEmbeddingProvider(
      createMemoryEmbeddingOptions({ baseUrl: `  ${server.baseUrl}/  ` }),
    );

    expect(result.provider?.id).toBe("openai-compatible");
    expect(result.provider?.model).toBe("text-embedding-bge-m3");
    expect(result.runtime).toMatchObject({
      id: "openai-compatible",
      inlineBatchTimeoutMs: 600_000,
      cacheKeyData: {
        provider: "openai-compatible",
        baseUrl: server.baseUrl,
        model: "text-embedding-bge-m3",
        dimensions: 3,
        inputType: "default",
        queryInputType: "query",
        documentInputType: "document",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-deployment": "tenant-a",
        },
      },
    });
    expect(server.requests).toHaveLength(0);

    await expect(result.provider?.embed("hello", { inputType: "query" })).resolves.toEqual([
      5, 0.5, 3,
    ]);
    await expect(
      result.provider?.embedBatch(["a", "abcd"], { inputType: "document" }),
    ).resolves.toEqual([
      [1, 0.5, 3],
      [4, 1.5, 3],
    ]);
    await expect(
      result.provider?.embedBatch(
        [
          {
            text: "structured doc",
            parts: [{ type: "text", text: "structured doc" }],
          },
        ],
        { inputType: "document" },
      ),
    ).resolves.toEqual([[14, 0.5, 3]]);

    expect(server.requests).toHaveLength(3);
    expect(server.requests[0]).toMatchObject({
      method: "POST",
      url: "/v1/embeddings",
      body: {
        model: "text-embedding-bge-m3",
        input: ["hello"],
        dimensions: 3,
        input_type: "query",
      },
    });
    expect(server.requests[0]?.body).not.toHaveProperty("encoding_format");
    expect(server.requests[0]?.headers.authorization).toBe("Bearer destination-header");
    expect(server.requests[0]?.headers["x-api-key"]).toBe("hidden");
    expect(server.requests[0]?.headers["x-deployment"]).toBe("tenant-a");
    expect(server.requests[1]?.body).toEqual({
      model: "text-embedding-bge-m3",
      input: ["a", "abcd"],
      dimensions: 3,
      input_type: "document",
    });
    expect(server.requests[2]?.body).toEqual({
      model: "text-embedding-bge-m3",
      input: ["structured doc"],
      dimensions: 3,
      input_type: "document",
    });
  });

  it("does not make generic embedding providers memory auto-selection candidates", async () => {
    const server = await startEmbeddingServer();

    await expect(
      createEmbeddingProvider(
        createMemoryEmbeddingOptions({
          provider: "auto",
          baseUrl: server.baseUrl,
        }),
      ),
    ).rejects.toThrow("Unknown memory embedding provider: openai");
    expect(server.requests).toHaveLength(0);
  });
});

function createMemoryEmbeddingOwner(generation: MemorySemanticProviderGeneration) {
  return Object.assign(Object.create(MemoryManagerEmbeddingOps.prototype), {
    provider: generation.provider,
    providerRuntime: generation.runtime,
    publishedDatabase: generation.database,
    syncProviderGeneration: generation,
    cache: { enabled: false },
    settings: { sync: {} },
    syncController: new AbortController(),
    markEmbeddingProviderFailure: () => {},
  }) as {
    settings: {
      sync: object;
      queryInstruction?: string;
      inputFormat?: { query: string; document: string };
    };
    embedQueryWithRetry: (text: string) => Promise<number[]>;
    embedBatchWithRetry: (texts: string[]) => Promise<number[][]>;
    embedChunksInBatches: (
      candidates: Array<MemoryIndexWorkItem & { chunk: IndexedMemoryChunk }>,
      generation: MemorySemanticProviderGeneration,
      maxTokens: number,
    ) => Promise<number[][]>;
  };
}

async function createMemoryEmbeddingOwnerForServer(
  baseUrl: string,
  overrides?: {
    provider?: string;
    model?: string;
    config?: OpenClawConfig;
    outputDimensionality?: number;
  },
) {
  const options = { ...createMemoryEmbeddingOptions({ baseUrl, ...overrides }), ...overrides };
  const created = await createEmbeddingProvider(options);
  const provider = created.provider;
  if (!provider) {
    throw new Error("expected the OpenAI-compatible embedding provider to be created");
  }
  const generation: MemorySemanticProviderGeneration = {
    kind: "semantic",
    provider,
    runtime: created.runtime,
    database: transportDatabase,
    cacheWritesInvalidated: false,
    providerKey: "integration-proof",
    identities: [],
  };
  return {
    owner: createMemoryEmbeddingOwner(generation),
    generation,
    options,
  };
}

function distinctCandidates(
  count: number,
): Array<MemoryIndexWorkItem & { chunk: IndexedMemoryChunk }> {
  return Array.from({ length: count }, (_, index) => ({
    chunk: {
      text: "x".repeat(index + 1),
      hash: `hash-${index}`,
      startLine: index + 1,
      endLine: index + 1,
      importance: null,
      triggers: null,
      projectKey: null,
    },
    entry: {
      path: `memory/chunk-${index}.md`,
      absPath: `/fixture/memory/chunk-${index}.md`,
      mtimeMs: 0,
      size: index + 1,
      hash: `hash-${index}`,
    },
    source: "memory",
  }));
}

describe("memory query instructions over real transport", () => {
  it.each([
    { model: "nvidia/Nemotron-3-Embed-8B-BF16" },
    { model: "hf.co/maternion/Nemotron-3.5-Embed-8B-GGUF:Q8_0" },
    { model: "generic-embedding-alias", inputFormat: { query: "query: ", document: "passage: " } },
  ])("formats both retrieval roles for $model", async ({ model, inputFormat }) => {
    const server = await startEmbeddingServer();
    const { owner } = await createMemoryEmbeddingOwnerForServer(server.baseUrl, {
      model,
    });
    owner.settings.inputFormat = inputFormat;
    await owner.embedBatchWithRetry(["remember this"]);
    await owner.embedQueryWithRetry("find this");
    owner.settings.queryInstruction = "custom: ";
    await owner.embedQueryWithRetry("find this");
    expect(server.requests.map(({ body }) => body.input)).toEqual([
      ["passage: remember this"],
      ["query: find this"],
      ["custom: find this"],
    ]);
  });

  it("keeps other Nemotron families raw and supports explicit empty prefixes", async () => {
    const server = await startEmbeddingServer();
    const { owner } = await createMemoryEmbeddingOwnerForServer(server.baseUrl, {
      model: "nvidia/llama-embed-nemotron-8b",
    });
    await owner.embedBatchWithRetry(["remember this"]);
    await owner.embedQueryWithRetry("find this");
    owner.settings.inputFormat = { query: "", document: "" };
    await owner.embedBatchWithRetry(["remember this"]);
    await owner.embedQueryWithRetry("find this");
    expect(server.requests[0]?.rawBody).toBe(server.requests[2]?.rawBody);
    expect(server.requests[1]?.rawBody).toBe(server.requests[3]?.rawBody);
    expect(server.requests.map(({ body }) => body.input)).toEqual([
      ["remember this"],
      ["find this"],
      ["remember this"],
      ["find this"],
    ]);
  });

  it("changes generic query bytes and vectors while preserving document requests", async () => {
    const server = await startEmbeddingServer();
    const { owner } = await createMemoryEmbeddingOwnerForServer(server.baseUrl, {
      model: "generic-embedding-alias",
    });
    const documents = await owner.embedBatchWithRetry(["remember this"]);
    const bare = await owner.embedQueryWithRetry("find this");
    owner.settings.queryInstruction = "search_query: ";
    const instructed = await owner.embedQueryWithRetry("find this");
    expect(instructed).toEqual([23, 0.5, 3]);
    expect(bare).toEqual([9, 0.5, 3]);
    expect(await owner.embedBatchWithRetry(["remember this"])).toEqual(documents);
    owner.settings.queryInstruction = "";
    expect(await owner.embedQueryWithRetry("find this")).toEqual(bare);
    expect(server.requests[0]?.rawBody).toBe(server.requests[3]?.rawBody);
    expect(server.requests[1]?.rawBody).toBe(server.requests[4]?.rawBody);
    expect(server.requests.map(({ body }) => body.input)).toEqual([
      ["remember this"],
      ["find this"],
      ["search_query: find this"],
      ["remember this"],
      ["find this"],
    ]);
    expect(server.requests[2]?.body).toEqual({
      ...server.requests[1]?.body,
      input: ["search_query: find this"],
    });
  });
});

describe("memory-core embedding batch recovery over real transport", () => {
  it.each([
    { model: "bge-large-zh", limit: 16, requests: [16, 16, 1] },
    {
      model: "qianfan/bge-large-en",
      resolvedModel: "bge-large-en",
      limit: 16,
      requests: [16, 16, 1],
    },
    { model: "Embedding-V1", limit: 16, requests: [16, 16, 1] },
    {
      model: "qianfan/qianfan/bge-large-en",
      resolvedModel: "qianfan/bge-large-en",
      limit: 33,
      requests: [33],
    },
    {
      model: "openai-compatible/qianfan/embedding-v1",
      resolvedModel: "qianfan/embedding-v1",
      limit: 33,
      requests: [33],
    },
    {
      model: "openai-compatible/embedding-v1",
      resolvedModel: "embedding-v1",
      limit: 16,
      requests: [16, 16, 1],
    },
    { model: "custom-embedding-model", limit: 33, requests: [33] },
  ])(
    "indexes 33 inputs using Qianfan's documented cap for $model",
    async ({ model, resolvedModel, limit, requests }) => {
      const server = await startEmbeddingServer({
        reject: (count) =>
          count > limit
            ? {
                status: 400,
                body: JSON.stringify({
                  error: {
                    code: "InvalidParameter",
                    message:
                      "The parameter inputspecified in the request are not valid: ... Request id: ...",
                    param: "input",
                    type: "BadRequest",
                  },
                }),
              }
            : undefined,
      });
      const { owner, generation, options } = await createMemoryEmbeddingOwnerForServer(
        server.baseUrl,
        {
          provider: "qianfan",
          model,
          config: createQianfanConfig(server.baseUrl),
        },
      );
      const embeddings = await owner.embedChunksInBatches(distinctCandidates(33), generation, 8000);
      expect(generation.provider.id).toBe("qianfan");
      expect(generation.runtime?.id).toBe("qianfan");
      const expected = resolvedModel ?? model;
      expect(generation.provider.model).toBe(expected);
      expect(generation.runtime?.cacheKeyData).toMatchObject({ model: expected });
      expect(server.requests.map((r) => r.body.model)).toEqual(requests.map(() => expected));
      expect(resolveEmbeddingProviderIndexIdentity(options)?.provider).toEqual({
        id: "qianfan",
        model: expected,
      });

      expect(server.requests.map((request) => (request.body.input as unknown[]).length)).toEqual(
        requests,
      );
      expect(embeddings).toEqual(
        Array.from({ length: 33 }, (_, index) => [index + 1, (index % limit) + 0.5, 3]),
      );
    },
  );

  it.each([
    { name: "environment", envKey: "fixture-env-key", expected: "fixture-env-key" },
    { name: "saved profile", expected: "fixture-profile-key" },
    { name: "remote API key", apiKey: "fixture-remote-key", expected: "fixture-remote-key" },
    { name: "remote header", header: "Bearer fixture-header-key", expected: "fixture-header-key" },
  ])("uses Qianfan $name credentials over HTTP", async ({ envKey, apiKey, header, expected }) => {
    await withOpenClawTestState({ label: "qianfan-embedding-auth" }, async (state) => {
      vi.stubEnv("QIANFAN_API_KEY", envKey);
      await state.writeAuthProfiles({
        version: 1,
        profiles: envKey
          ? {}
          : {
              "qianfan:default": {
                type: "api_key",
                provider: "qianfan",
                key: "fixture-profile-key",
              },
            },
      });
      const server = await startEmbeddingServer({ authorization: `Bearer ${expected}` });
      const result = await createEmbeddingProvider({
        config: createQianfanConfig(server.baseUrl),
        agentDir: state.agentDir(),
        provider: "qianfan",
        fallback: "none",
        model: "bge-large-zh",
        remote: { apiKey, headers: header ? { Authorization: header } : undefined },
      });
      await expect(result.provider?.embed("hello")).resolves.toEqual([5, 0.5, 3]);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${expected}`);
    });
  });

  it("does not send Qianfan credentials to a different remote destination", async () => {
    await withOpenClawTestState({ label: "qianfan-embedding-destination" }, async (state) => {
      vi.stubEnv("QIANFAN_API_KEY", "fixture-env-key");
      const providerServer = await startEmbeddingServer();
      const remoteServer = await startEmbeddingServer();
      await expect(
        createEmbeddingProvider({
          config: createQianfanConfig(providerServer.baseUrl),
          agentDir: state.agentDir(),
          provider: "qianfan",
          fallback: "none",
          model: "bge-large-zh",
          remote: { baseUrl: remoteServer.baseUrl },
        }),
      ).rejects.toThrow("embedding credentials are not configured");
      expect(remoteServer.requests).toEqual([]);
    });
  });

  it.each([
    {
      message: "input array max 10",
      count: 33,
      limit: 10,
      maxInputsPerRequest: 10,
      requests: [10, 10, 10, 3],
    },
    {
      message: "input array max 10",
      count: 33,
      limit: 10,
      maxInputsPerRequest: 20,
      requests: [20, 10, 10, 13, 10, 3],
    },
    {
      message: "batch size is invalid, it should not be larger than 10",
      count: 33,
      limit: 10,
      requests: [33, 10, 10, 10, 3],
    },
    { message: "input array max 64", count: 100, limit: 64, requests: [100, 64, 36] },
    {
      message: "input数组最大不得超过10条",
      count: 33,
      limit: 10,
      requests: [33, 10, 10, 10, 3],
    },
    {
      message: "Embeddings API input limit exceeded: max 10, got 33",
      count: 33,
      limit: 10,
      requests: [33, 10, 10, 10, 3],
    },
    {
      message: "request header fields too large",
      count: 100,
      limit: 50,
      requests: [100, 50, 50],
    },
  ])(
    "embeds in order for $message with declared cap $maxInputsPerRequest",
    async ({ message, count, limit, requests, maxInputsPerRequest }) => {
      const server = await startEmbeddingServer({
        reject: (inputCount) =>
          inputCount > limit
            ? { status: 400, body: JSON.stringify({ error: { message } }) }
            : undefined,
      });
      const { owner, generation } = await createMemoryEmbeddingOwnerForServer(server.baseUrl);
      generation.provider.maxInputsPerRequest = maxInputsPerRequest;
      const embeddings = await owner.embedChunksInBatches(
        distinctCandidates(count),
        generation,
        8000,
      );

      expect(server.requests.map((request) => (request.body.input as unknown[]).length)).toEqual(
        requests,
      );
      expect(embeddings).toEqual(
        Array.from({ length: count }, (_, index) => [index + 1, (index % limit) + 0.5, 3]),
      );
    },
  );

  it.each([
    "input array must contain strings",
    "input array item max length 64",
    "input array max 64 tokens",
    "input array max 64tokens",
    "input array max 64.5",
  ])("does not split a terminal provider rejection: %s", async (message) => {
    const server = await startEmbeddingServer({
      reject: () => ({
        status: 400,
        body: JSON.stringify({
          error: { code: "1214", message },
        }),
      }),
    });
    const { owner, generation } = await createMemoryEmbeddingOwnerForServer(server.baseUrl);
    await expect(
      owner.embedChunksInBatches(distinctCandidates(100), generation, 8000),
    ).rejects.toMatchObject({
      code: "MEMORY_EMBEDDING_OPERATION_FAILED",
      operation: "batch",
    });
    expect(server.requests).toHaveLength(1);
  });

  it("does not retry or split when the endpoint ignores requested dimensions", async () => {
    const server = await startEmbeddingServer();
    const { owner, generation } = await createMemoryEmbeddingOwnerForServer(server.baseUrl, {
      outputDimensionality: 2,
    });
    await expect(
      owner.embedChunksInBatches(distinctCandidates(4), generation, 8000),
    ).rejects.toMatchObject({
      code: "MEMORY_EMBEDDING_OPERATION_FAILED",
      operation: "batch",
      message: expect.stringContaining(
        "expected 2 dimensions, got 3 at index 0; the endpoint did not honor the requested dimensions",
      ),
    });
    expect(server.requests.map((request) => request.body.dimensions)).toEqual([2]);
  });
});
