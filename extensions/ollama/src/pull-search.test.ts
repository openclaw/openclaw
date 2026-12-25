import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerOllamaPullGatewayMethods } from "./pull-gateway.js";

type Handler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
type HandlerOptions = Parameters<Handler>[0];

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await closeServers();
});

function closeServers() {
  return Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function reply(body: unknown, status = 200) {
  return (_request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
}

function llmman(baseUrl: string, extra: Record<string, unknown> = {}): OpenClawConfig {
  return {
    models: { providers: { llmman: { baseUrl, models: [] }, ...extra } },
  } as OpenClawConfig;
}

function search(config: OpenClawConfig, params: unknown, connectionSignal?: AbortSignal) {
  return invoke("ollama.pull.search", config, params, connectionSignal);
}

async function invoke(
  method: string,
  config: OpenClawConfig,
  params: unknown,
  connectionSignal?: AbortSignal,
) {
  const registerGatewayMethod = vi.fn<OpenClawPluginApi["registerGatewayMethod"]>();
  registerOllamaPullGatewayMethods(createTestPluginApi({ registerGatewayMethod }));
  const handler = registerGatewayMethod.mock.calls.find(([name]) => name === method)![1];
  const respond = vi.fn();
  const value = await handler({
    req: { type: "req", id: "1", method },
    params,
    respond,
    client: { connId: "conn-1", connectionSignal } as HandlerOptions["client"],
    context: { getRuntimeConfig: () => config } as unknown as HandlerOptions["context"],
    isWebchatConnect: () => false,
  } as HandlerOptions);
  const failure = respond.mock.calls[0]?.[2] as { code: string; message: string } | undefined;
  return { value, failure };
}

const query = (extra: Record<string, unknown> = {}) => ({
  provider: "llmman",
  query: "qwen",
  ...extra,
});

describe("ollama.pull.search", () => {
  it.each([
    ["the ollama provider", { provider: "ollama", query: "qwen" }, "only available for llmman"],
    ["a base URL", query({ baseUrl: "http://evil.test" }), "Send provider and query"],
    ["a blank query", query({ query: "  \t " }), "query must be"],
    ["a long query", query({ query: "q".repeat(201) }), "query must be"],
    ["control characters", query({ query: "qw\u0000en" }), "query must be"],
  ])("rejects %s without contacting a server", async (_name, params, message) => {
    const requested = vi.fn(reply({ models: [] }));
    const root = await listen(requested);

    const { value, failure } = await search(llmman(root), params);

    expect(value).toBeUndefined();
    expect(failure).toMatchObject({ code: "INVALID_REQUEST" });
    expect(failure!.message).toContain(message);
    expect(requested).not.toHaveBeenCalled();
  });

  it("asks only the configured server, with the encoded query and no credentials", async () => {
    const seen: IncomingMessage[] = [];
    const root = await listen((request, response) => {
      seen.push(request);
      reply({ models: [] })(request, response);
    });
    const other = vi.fn(reply({ models: [] }));
    const otherRoot = await listen(other);
    const config = llmman(`${root}/v1`, { ollama: { baseUrl: otherRoot, models: [] } });
    config.models!.providers!.llmman!.apiKey = "secret-key";

    const { value } = await search(config, query({ query: "  qwen 3&x=1#/é " }));

    expect(value).toEqual({ models: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/llmman/search?q=qwen+3%26x%3D1%23%2F%C3%A9&limit=30&fit=1");
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(other).not.toHaveBeenCalled();
  });

  it("keeps only well-formed rows, coerces their numbers and caps the count", async () => {
    const models = [
      { name: "docker.io/ai/qwen3", pulls: 1200.7, likes: 3, size: 4_700_000_000, fit: 16 },
      { name: "hf.co/org/model", pulls: -1, size: null, fit: "16", extra: "dropped" },
      { name: "has space" },
      { name: "x".repeat(513) },
      { name: 7 },
      "docker.io/ai/other",
      { name: " padded " },
    ];
    const root = await listen(reply({ models }));
    const flood = await listen(
      reply({ models: Array.from({ length: 150 }, (_unused, index) => ({ name: `m${index}` })) }),
    );

    const rows = await search(llmman(root), query());
    const capped = await search(llmman(flood), query());

    expect(rows.value).toEqual({
      models: [
        { name: "docker.io/ai/qwen3", pulls: 1200, size: 4_700_000_000, fit: 16 },
        { name: "hf.co/org/model" },
        { name: "padded" },
      ],
    });
    expect((capped.value as { models: unknown[] }).models).toHaveLength(100);
  });

  it("offers exactly the references that Pull accepts, normalized the same way", async () => {
    const candidates = [
      " docker.io/ai/qwen3 ",
      "hf.co/org/" + "m".repeat(502),
      "hf.co/org/" + "m".repeat(503),
      "has space",
      "tab\tname",
      "bell\u0007",
      "   ",
    ];
    const pulled: string[] = [];
    const root = await listen((request, response) => {
      if (request.url === "/api/pull") {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          pulled.push((JSON.parse(body) as { model: string }).model);
          response.writeHead(200, { "content-type": "application/x-ndjson" });
          response.end(`${JSON.stringify({ status: "success" })}\n`);
        });
        return;
      }
      reply({ models: candidates.map((name) => ({ name })) })(request, response);
    });
    const config = llmman(root);

    const offered = (
      (await search(config, query())).value as { models: Array<{ name: string }> }
    ).models.map((row) => row.name);
    const accepted: string[] = [];
    for (const [index, model] of candidates.entries()) {
      const { failure } = await invoke("ollama.pull.start", config, {
        pullId: `pull-${index}`,
        provider: "llmman",
        model,
      });
      if (!failure) {
        accepted.push(model.trim());
      }
    }

    expect(offered).toEqual(["docker.io/ai/qwen3", "hf.co/org/" + "m".repeat(502)]);
    expect(accepted).toEqual(offered);
    expect(pulled).toEqual(offered);
  });

  it.each([
    [502, "model registries"],
    [401, "requires an API key, which the pull card does not send"],
    [403, "llmman search"],
    [
      404,
      "Search isn't available on this llmman server. You can still type a model reference below and press Pull.",
    ],
    [500, "HTTP 500"],
  ])("reports HTTP %s with a short message", async (status, message) => {
    const root = await listen(reply({ error: "no" }, status));

    const { value, failure } = await search(llmman(root), query());

    expect(value).toBeUndefined();
    expect(failure).toMatchObject({ code: "UNAVAILABLE" });
    expect(failure!.message).toContain(message);
  });

  it.each([
    ["unparseable JSON", "not json"],
    ["a reply without models", { rows: [] }],
  ])("reports %s as unreadable", async (_name, body) => {
    const root = await listen(reply(body));

    const { failure } = await search(llmman(root), query());

    expect(failure).toMatchObject({ code: "UNAVAILABLE" });
    expect(failure!.message).toContain("could not read");
  });

  it("reports an unreachable server", async () => {
    const root = await listen(() => undefined);
    await closeServers();

    const { failure } = await search(llmman(root), query());

    expect(failure).toMatchObject({ code: "UNAVAILABLE" });
    expect(failure!.message).toContain("Could not reach the llmman server");
  });

  it("gives up after 15 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const root = await listen(() => undefined);

    const { failure } = await search(llmman(root), query());

    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(failure!.message).toContain("did not answer the search in time");
  });

  it("stops the request to llmman when the connection closes", async () => {
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const root = await listen((_request, response) => {
      response.on("close", () => closed.resolve());
      started.resolve();
    });
    const connection = new AbortController();

    const pending = search(llmman(root), query(), connection.signal);
    await started.promise;
    connection.abort();

    await pending;
    await closed.promise;
  }, 5000);
});
