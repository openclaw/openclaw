import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { buffer as consumeBuffer } from "node:stream/consumers";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listenOnLoopback,
  startHangingLoopbackServer,
} from "../../test-support/hanging-loopback-server.js";
import { createOllamaEmbeddingProvider } from "./embedding-provider.js";
import { ollamaMemoryEmbeddingProviderAdapter } from "./memory-embedding-adapter.js";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:dns/promises") & { default: typeof import("node:dns/promises") }
  >();
  const overrides = {
    lookup: (...args: Parameters<typeof actual.lookup>) =>
      args[0].endsWith(".ollama.test")
        ? Promise.resolve([{ address: "127.0.0.1", family: 4 }])
        : actual.lookup(...args),
  };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});

type OllamaRequest = {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  proxyAuthorization: string | undefined;
  proxyAuth: string | undefined;
  body: string;
};

type OllamaServer = {
  baseUrl: string;
  requests: OllamaRequest[];
};

const servers: Array<{ close: () => Promise<void> }> = [];

function mixPercentEscapeCase(value: string): string {
  return value.replace(/%[0-9A-F]{2}/gu, (escape, offset: number) =>
    offset % 2 === 0 ? escape.toLowerCase() : escape,
  );
}

async function startOllamaServer(
  respond: (request: OllamaRequest) => {
    status: number;
    body: string;
    headers?: Record<string, string>;
  },
): Promise<OllamaServer> {
  const requests: OllamaRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const bodyBuffer = await consumeBuffer(req);
      const request: OllamaRequest = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        proxyAuthorization: req.headers["proxy-authorization"],
        proxyAuth:
          typeof req.headers["x-proxy-auth"] === "string" ? req.headers["x-proxy-auth"] : undefined,
        body: bodyBuffer.toString("utf8"),
      };
      requests.push(request);
      const response = respond(request);
      res.writeHead(response.status, { "content-type": "application/json", ...response.headers });
      res.end(response.body);
    })();
  });

  const port = await listenOnLoopback(server);

  servers.push({
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  });

  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

type EmbeddingOptions = Parameters<typeof ollamaMemoryEmbeddingProviderAdapter.create>[0];
function createOptions(baseUrl: string, remote: EmbeddingOptions["remote"] = {}): EmbeddingOptions {
  return {
    config: {},
    provider: "ollama",
    model: "test-embedding",
    fallback: "none",
    remote: { baseUrl, ...remote },
  };
}

async function captureEmbeddingError(options: EmbeddingOptions): Promise<Error | undefined> {
  const { provider } = await createOllamaEmbeddingProvider(options);
  try {
    await provider.embed("hello", { inputType: "query" });
  } catch (error) {
    return error as Error;
  }
  return undefined;
}

function expectRequest(server: OllamaServer, headers: Partial<OllamaRequest>) {
  expect(server.requests).toEqual([
    {
      method: "POST",
      url: "/api/embed",
      authorization: undefined,
      proxyAuthorization: undefined,
      proxyAuth: undefined,
      body: JSON.stringify({ model: "test-embedding", input: "hello", truncate: false }),
      ...headers,
    },
  ]);
}

describe("Ollama embedding provider real transport", () => {
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    const pending = servers.splice(0);
    await Promise.all(pending.map((server) => server.close()));
  });

  it("rejects oversized input instead of silently embedding a truncated prefix", async () => {
    const input = `${"synthetic context ".repeat(16)}retain the final fact`;
    const server = await startOllamaServer((request) => {
      const body = JSON.parse(request.body) as { truncate?: boolean };
      // Ollama defaults to truncation; opting out must expose its context error.
      return body.truncate === false
        ? {
            status: 400,
            body: JSON.stringify({ error: "the input length exceeds the context length" }),
          }
        : { status: 200, body: JSON.stringify({ embeddings: [[1, 0]] }) };
    });
    const { provider } = await createOllamaEmbeddingProvider(createOptions(server.baseUrl));
    await expect(provider.embed(input, { inputType: "query" })).rejects.toThrow(
      "the input length exceeds the context length",
    );
    expectRequest(server, {
      body: JSON.stringify({ model: "test-embedding", input, truncate: false }),
    });
  });

  it.each([false, true])(
    "embeds through a configured local hostname, override=%s",
    async (override) => {
      const server = await startOllamaServer(() => ({
        status: 200,
        body: JSON.stringify({ models: [], embeddings: [[1, 0]] }),
      }));
      const baseUrl = server.baseUrl.replace("127.0.0.1", "configured.ollama.test");
      const { provider } = await ollamaMemoryEmbeddingProviderAdapter.create({
        provider: "ollama",
        model: "test-embedding",
        fallback: "none",
        config: { models: { providers: { ollama: { baseUrl, models: [] } } } },
        remote: override ? { baseUrl } : undefined,
      });
      if (!provider) {
        throw new Error("Expected fixture embedding provider");
      }
      await expect(provider.embed("hello", { inputType: "query" })).resolves.toEqual([1, 0]);
      expect(server.requests.map((request) => request.url)).toEqual(["/api/tags", "/api/embed"]);
    },
  );

  it.each([false, true])("blocks an unrelated private hostname, redirect=%s", async (redirect) => {
    const target = await startOllamaServer(() => ({
      status: 200,
      body: JSON.stringify({ embeddings: [[1, 0]] }),
    }));
    const targetUrl = target.baseUrl.replace("127.0.0.1", "unrelated.ollama.test");
    const source = await startOllamaServer(() => ({
      status: 307,
      body: "",
      headers: { location: `${targetUrl}/api/embed` },
    }));
    const baseUrl = source.baseUrl.replace("127.0.0.1", "configured.ollama.test");
    const { provider } = await createOllamaEmbeddingProvider({
      ...createOptions(baseUrl),
      config: { models: { providers: { ollama: { baseUrl, models: [] } } } },
      remote: redirect ? undefined : { baseUrl: targetUrl },
    });
    await expect(provider.embed("hello", { inputType: "query" })).rejects.toThrow(/Blocked/);
    expect(target.requests).toEqual([]);
    expect(source.requests).toHaveLength(redirect ? 1 : 0);
  });

  it("separates alias caches by model digest while preserving embedding-only endpoints", async () => {
    let digest: string | undefined = "first-model-digest";
    const server = await startOllamaServer((request) =>
      request.url === "/api/tags"
        ? {
            status: digest ? 200 : 404,
            body: JSON.stringify({ models: [{ name: "alias:latest", digest }] }),
          }
        : { status: 200, body: JSON.stringify({ embeddings: [[1, 0]] }) },
    );
    const create = () =>
      ollamaMemoryEmbeddingProviderAdapter.create({
        config: {},
        provider: "ollama",
        model: "ollama/alias",
        fallback: "none",
        remote: { baseUrl: server.baseUrl, headers: { "X-Proxy-Auth": "fixture-proxy-key" } },
      });
    const cold = ollamaMemoryEmbeddingProviderAdapter.resolveIndexModel?.("ollama/alias", "ollama");
    expect(server.requests).toHaveLength(0);
    const first = await create();
    expect(cold).toBe("alias");
    expect(first.provider?.model).toBe(cold);
    const legacyIdentity = {
      provider: "ollama",
      baseUrl: server.baseUrl,
      model: "alias",
      outputDimensionality: undefined,
      headersHash: createHash("sha256")
        .update(JSON.stringify([["X-Proxy-Auth", "fixture-proxy-key"]]))
        .digest("hex"),
    };
    expect(first.runtime?.cacheKeyData).toMatchObject({
      model: "alias",
      modelDigest: "first-model-digest",
    });
    expect(first.runtime?.indexIdentityAliases).toEqual([
      { model: "alias", cacheKeyData: legacyIdentity },
    ]);
    digest = "second-model-digest";
    const second = await create();
    expect(second.runtime?.cacheKeyData).toEqual({
      ...first.runtime?.cacheKeyData,
      modelDigest: "second-model-digest",
    });
    expect(second.runtime?.indexIdentityAliases).toEqual(first.runtime?.indexIdentityAliases);
    digest = undefined;
    const embeddingOnly = await create();
    expect(embeddingOnly.runtime?.cacheKeyData).not.toHaveProperty("modelDigest");
    expect(embeddingOnly.runtime?.cacheKeyData).toEqual(legacyIdentity);
    expect(embeddingOnly.runtime?.indexIdentityAliases).toBeUndefined();
    if (!embeddingOnly.provider) {
      throw new Error("Expected fixture embedding provider");
    }
    await expect(embeddingOnly.provider.embed("hello", { inputType: "query" })).resolves.toEqual([
      1, 0,
    ]);
    expect(JSON.parse(server.requests.at(-1)!.body)).toMatchObject({ model: "alias" });
    expect(server.requests.filter((request) => request.url === "/api/tags")).toEqual(
      Array.from({ length: 3 }, () => ({
        method: "GET",
        url: "/api/tags",
        authorization: undefined,
        proxyAuthorization: undefined,
        proxyAuth: "fixture-proxy-key",
        body: "",
      })),
    );
  });

  it.each([503, 501, 401, 429])(
    "rejects provider creation when tags return HTTP %s",
    async (status) => {
      const server = await startOllamaServer(() => ({
        status,
        body: JSON.stringify({ error: "model discovery unavailable" }),
      }));
      await expect(
        ollamaMemoryEmbeddingProviderAdapter.create(createOptions(server.baseUrl)),
      ).rejects.toThrow(
        `Ollama embedding provider unavailable: could not read ${server.baseUrl}/api/tags: HTTP ${status}`,
      );
    },
  );

  it("does not echo URL credentials when discovery cannot connect", async () => {
    const server = await startHangingLoopbackServer();
    await server.close();
    const url = new URL(server.origin);
    url.username = "private-tenant";
    url.password = "private-password";
    const error = await ollamaMemoryEmbeddingProviderAdapter
      .create(createOptions(url.href))
      .then(() => undefined, formatErrorMessage);
    expect(error).toBe(
      `Ollama embedding provider unavailable: could not read ${server.origin}/api/tags: request failed`,
    );
  });

  it("keeps private routes, query values, and malformed tags payloads out of errors", async () => {
    const server = await startOllamaServer(() => ({ status: 200, body: "opaque-marker" }));
    const baseUrl = `${server.baseUrl}/private-route?tenant=opaque-query`;
    const failure = await ollamaMemoryEmbeddingProviderAdapter
      .create(createOptions(baseUrl))
      .then(() => undefined, formatErrorMessage);
    expect(failure).toBe(
      `Ollama embedding provider unavailable: could not read ${server.baseUrl}/…/api/tags: invalid or incomplete model list response`,
    );
  });

  it.each([
    { status: 405, models: [] },
    { status: 200, models: [{ name: "other-model", digest: "other-digest" }] },
    { status: 200, models: [{ name: "test-embedding:latest" }] },
  ])("preserves digest-less proxies for $status and $models", async ({ status, models }) => {
    const server = await startOllamaServer(() => ({
      status,
      body: JSON.stringify({ models }),
    }));
    const result = await ollamaMemoryEmbeddingProviderAdapter.create(createOptions(server.baseUrl));
    expect(result.runtime?.cacheKeyData).toEqual({
      provider: "ollama",
      baseUrl: server.baseUrl,
      model: "test-embedding",
      outputDimensionality: undefined,
    });
    expect(result.runtime?.indexIdentityAliases).toBeUndefined();
  });

  it("rejects provider creation when the Ollama connection is refused", async () => {
    const server = await startHangingLoopbackServer();
    await server.close();
    await expect(
      ollamaMemoryEmbeddingProviderAdapter.create(createOptions(server.origin)),
    ).rejects.toThrow(
      `Ollama embedding provider unavailable: could not read ${server.origin}/api/tags`,
    );
  });

  it("rejects provider creation when tags exceed the five-second deadline", async () => {
    const server = await startHangingLoopbackServer();
    servers.push(server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const pending = ollamaMemoryEmbeddingProviderAdapter.create(createOptions(server.origin));
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const rejected = expect(pending).rejects.toThrow(
      `Ollama embedding provider unavailable: could not read ${server.origin}/api/tags`,
    );
    await server.waitForRequestCount(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
  });

  it("redacts bare authorization credentials reflected under unknown fields", async () => {
    const authorizationCredential = "v9M2q7L4n8R6t1W5c3K0";
    const proxyAuthorizationCredential = "p4Z8m1D7s5J2x9Q6h3V0";
    const server = await startOllamaServer((request) => ({
      status: 429,
      body: JSON.stringify({
        error: "rate limit exceeded",
        upstreamEcho: request.authorization?.replace(/^\S+\s+/u, ""),
        proxyUpstreamEcho: request.proxyAuthorization?.replace(/^\S+\s+/u, ""),
      }),
    }));

    const error = await captureEmbeddingError(
      createOptions(server.baseUrl, {
        headers: {
          Authorization: `Bearer ${authorizationCredential}`,
          "Proxy-Authorization": `Basic ${proxyAuthorizationCredential}`,
        },
      }),
    );
    expectRequest(server, {
      authorization: `Bearer ${authorizationCredential}`,
      proxyAuthorization: `Basic ${proxyAuthorizationCredential}`,
    });
    expect(error?.message).toContain("Ollama embed HTTP 429");
    expect(error?.message).toContain("rate limit exceeded");
    expect(error?.message).not.toContain(authorizationCredential);
    expect(error?.message).not.toContain(proxyAuthorizationCredential);
  });

  it("redacts a form-serialized custom SecretRef header from embed errors", async () => {
    const proxyAuth = "proxy AAAAUNIQUEOLLAMA~PROXYSECRET XXXX11112222";
    const formEncodedProxyAuth = new URLSearchParams([["value", proxyAuth]])
      .toString()
      .slice("value=".length);
    const reflectedFormEncodedProxyAuth = mixPercentEscapeCase(formEncodedProxyAuth);
    vi.stubEnv("OLLAMA_PROXY_AUTH", proxyAuth);
    const server = await startOllamaServer((request) => ({
      status: 403,
      body: JSON.stringify({
        error: "forbidden",
        upstreamEcho: request.proxyAuth
          ? mixPercentEscapeCase(
              new URLSearchParams([["value", request.proxyAuth]]).toString().slice("value=".length),
            )
          : undefined,
      }),
    }));

    const ollama = {
      baseUrl: server.baseUrl,
      models: [],
      headers: {
        "X-Proxy-Auth": { source: "env" as const, provider: "default", id: "OLLAMA_PROXY_AUTH" },
      },
    };
    const error = await captureEmbeddingError({
      ...createOptions(server.baseUrl),
      remote: undefined,
      config: { models: { providers: { ollama } } },
    });

    expectRequest(server, { proxyAuth });
    expect(error?.message).toContain("Ollama embed HTTP 403");
    expect(error?.message).toContain("forbidden");
    expect(error?.message).not.toContain(proxyAuth);
    expect(error?.message).not.toContain(formEncodedProxyAuth);
    expect(error?.message).not.toContain(reflectedFormEncodedProxyAuth);
    expect(error?.message).not.toContain("UNIQUEOLLAMAPROXYSECRET");
  });

  it("redacts a configured header prefix split by the 8 KiB error cap", async () => {
    const proxyAuth = "embedding-boundary-credential-secret";
    const retainedPrefix = proxyAuth.slice(0, -5);
    const safeMarker = "bounded embedding diagnostic: ";
    const body = `${safeMarker}${"x".repeat(8 * 1024 - safeMarker.length - retainedPrefix.length)}${proxyAuth} trailing text`;
    const server = await startOllamaServer(() => ({ status: 429, body }));

    const error = await captureEmbeddingError(
      createOptions(server.baseUrl, {
        headers: { "X-Proxy-Auth": proxyAuth },
      }),
    );

    expect(error?.message).toContain(safeMarker);
    expect(error?.message).not.toContain(retainedPrefix);
    expect(error?.message).not.toContain(proxyAuth);
  });

  it("returns normalized vectors on a successful response", async () => {
    const apiKey = "ollama_test_success_credential";
    const proxyAuth = "ollama_test_success_proxy_credential";
    const server = await startOllamaServer(() => ({
      status: 200,
      body: JSON.stringify({ embeddings: [[3, 4]] }),
    }));
    const options = createOptions(server.baseUrl, {
      apiKey,
      headers: { "X-Proxy-Auth": proxyAuth },
    });
    const { provider } = await createOllamaEmbeddingProvider(options);

    const vector = await provider.embed("hello", { inputType: "query" });

    expectRequest(server, { authorization: `Bearer ${apiKey}`, proxyAuth });
    expect(vector[0]).toBeCloseTo(0.6, 5);
    expect(vector[1]).toBeCloseTo(0.8, 5);
  });
});
