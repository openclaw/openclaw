import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelTrackedTextResponse,
  createStreamingResponse,
} from "../../test-support/streaming-error-response.js";
type EndpointCall = {
  url: string;
  timeoutSeconds: number;
  init: RequestInit;
  signal?: AbortSignal;
};
type JsonRecord = Record<string, unknown>;

const endpointMockState = vi.hoisted(() => ({
  calls: [] as EndpointCall[],
  responses: [] as Response[],
}));
vi.mock("openclaw/plugin-sdk/provider-web-search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/provider-web-search")>();
  return {
    ...actual,
    withTrustedWebSearchEndpoint: vi.fn(
      async (params: EndpointCall, run: (response: Response) => Promise<unknown>) => {
        endpointMockState.calls.push(params);
        const response = endpointMockState.responses.shift();
        if (!response) {
          throw new Error("Missing mocked Parallel response.");
        }
        return await run(response);
      },
    ),
  };
});
import { createParallelWebSearchProvider } from "../web-search-contract-api.js";
import { createParallelFreeWebSearchProvider } from "./parallel-free-web-search-provider.js";
const EMPTY_SEARCH_RESPONSE = { search_id: "x", session_id: "y", results: [] };
const EXAMPLE_RESULT = {
  url: "https://example.com",
  title: "Example",
  publish_date: "2024-01-01",
  excerpts: ["hi"],
};
const WRAPPED_TITLE = expect.stringContaining("\n---\nExample\n<<<END_EXTERNAL_UNTRUSTED_CONTENT");
function enqueueJson(body: unknown = EMPTY_SEARCH_RESPONSE): void {
  endpointMockState.responses.push(Response.json(body));
}
function paidTool(searchConfig: Record<string, unknown> = { parallel: { apiKey: "par-secret" } }) {
  return expectDefined(
    createParallelWebSearchProvider().createTool({ config: {}, searchConfig } as never),
    "Parallel tool definition",
  );
}
function freeTool(searchConfig: Record<string, unknown> = {}) {
  return expectDefined(
    createParallelFreeWebSearchProvider().createTool({ config: {}, searchConfig }),
    "Parallel free tool definition",
  );
}
function endpointCall(index: number): EndpointCall {
  return expectDefined(endpointMockState.calls[index], `Parallel endpoint call ${index}`);
}
function readBody(call: EndpointCall = endpointCall(0)): JsonRecord {
  if (typeof call.init.body !== "string") {
    throw new Error("Expected a JSON string body.");
  }
  return JSON.parse(call.init.body) as JsonRecord;
}
function callArguments(index = 2): JsonRecord {
  return (readBody(endpointCall(index)).params as JsonRecord).arguments as JsonRecord;
}
function headerOf(call: EndpointCall, name: string): string | undefined {
  return (call.init.headers as Record<string, string>)[name];
}
async function searchError(tool: ReturnType<typeof paidTool>, query: string): Promise<Error> {
  const error: unknown = await tool
    .execute({ search_queries: [query] })
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}
function pushMcpHandshake(
  toolPayload: unknown,
  sessionId: string | null = "sess-1",
  protocolVersion: string | null = "2025-06-18",
): void {
  endpointMockState.responses.push(
    Response.json(
      { jsonrpc: "2.0", id: "i", result: protocolVersion ? { protocolVersion } : {} },
      { headers: sessionId === null ? {} : { "mcp-session-id": sessionId } },
    ),
    Response.json({ jsonrpc: "2.0" }),
    Response.json({
      jsonrpc: "2.0",
      id: "c",
      result: {
        content: [
          ...["{", "null", "[]", "42"].map((text) => ({ type: "text", text })),
          { type: "text", text: JSON.stringify(toolPayload) },
        ],
      },
    }),
  );
}
beforeEach(() => {
  endpointMockState.calls = [];
  endpointMockState.responses = [];
});
describe("Parallel cache policy", () => {
  it.each(["paid", "free"] as const)(
    "keeps %s requests with a field delimiter collision in separate cache entries",
    async (transport) => {
      const enqueue = transport === "paid" ? enqueueJson : pushMcpHandshake;
      const prefix = `parallel-${transport}-field-delimiter`;
      const [firstArgs, secondArgs]: [JsonRecord, JsonRecord] = [
        { objective: `${prefix}:a:b`, search_queries: ["c"] },
        { objective: `${prefix}:a`, search_queries: ["b:c"] },
      ];
      const tool = transport === "paid" ? paidTool() : freeTool();
      enqueue({ search_id: "first", results: [] });
      enqueue({ search_id: "second", results: [] });

      expect(await tool.execute(firstArgs)).toMatchObject({ searchId: "first" });
      expect(await tool.execute(secondArgs)).toMatchObject({ searchId: "second" });
      expect(await tool.execute(firstArgs)).toMatchObject({ searchId: "first", cached: true });
      expect(await tool.execute(secondArgs)).toMatchObject({ searchId: "second", cached: true });
      expect(endpointMockState.calls).toHaveLength(transport === "paid" ? 2 : 6);
    },
  );

  it("caps returned and cached results when Parallel exceeds the requested count", async () => {
    pushMcpHandshake({
      search_id: "parallel-result-cap",
      session_id: "parallel-cap-session",
      results: [
        { url: "https://example.com/first", title: "First", excerpts: ["first"] },
        { url: "https://example.com/second", title: "Second", excerpts: ["second"] },
      ],
      warnings: ["provider warning"],
      usage: [{ count: 1 }],
    });
    const tool = freeTool();
    const args = {
      search_queries: ["parallel free result count owner"],
      session_id: "parallel-cap-session",
      count: 1,
    };

    const first = await tool.execute(args);
    const cached = await tool.execute(args);

    expect(endpointMockState.calls).toHaveLength(3);
    expect(callArguments()).toMatchObject({ session_id: args.session_id });
    expect(first).toMatchObject({
      provider: "parallel-free",
      count: 1,
      searchId: "parallel-result-cap",
      sessionId: "parallel-cap-session",
      warnings: ["provider warning"],
      usage: [{ count: 1 }],
      results: [{ url: "https://example.com/first" }],
    });
    expect(first.results).toHaveLength(1);
    expect(cached).toEqual({ ...first, cached: true });
  });
});

describe("parallel web search provider", () => {
  it("returns a stable missing-key payload that points at the real config path", async () => {
    await expect(paidTool({}).execute({ search_queries: ["openclaw"] })).resolves.toEqual({
      error: "missing_parallel_api_key",
      message:
        "web_search (parallel) needs a Parallel API key. Set PARALLEL_API_KEY in the Gateway environment, or configure plugins.entries.parallel.config.webSearch.apiKey.",
      docs: "https://docs.openclaw.ai/tools/parallel-search",
    });
    expect(endpointMockState.calls).toHaveLength(0);
  });
  it("resolves and validates configured search endpoints at the request boundary", async () => {
    enqueueJson();
    await paidTool({
      parallel: { apiKey: "par-secret", baseUrl: "proxy.example/parallel/v1/search/" },
    }).execute({ search_queries: ["openclaw"] });
    expect(endpointCall(0).url).toBe("https://proxy.example/parallel/v1/search");
    expect(endpointMockState.calls).toHaveLength(1);
  });
  it.each([
    "ftp://fixture-user:fixture-url-password@proxy.example/parallel?api_key=fixture-query-token",
    "fixture-user:fixture-url-password@proxy.example:invalid/parallel?api_key=fixture-query-token",
    "custom://fixture-user:fixture-url-password@proxy.example/parallel?api_key=fixture-query-token",
  ])("redacts credentials from rejected custom endpoint %s", async (baseUrl) => {
    const result = await paidTool({
      parallel: { apiKey: "par-secret", baseUrl },
    }).execute({ search_queries: ["invalid credential-bearing endpoint"] });
    expect(result.message).not.toContain("fixture-url-password");
    expect(result.message).not.toContain("fixture-query-token");
    expect(result).toMatchObject({
      error: "invalid_base_url",
      message: expect.stringContaining("plugins.entries.parallel.config.webSearch.baseUrl"),
    });
    expect(endpointMockState.calls).toHaveLength(0);
  });
  it("normalizes bounded request fields before sending them", async () => {
    enqueueJson();
    await paidTool().execute({
      objective: `  ${"x".repeat(4999)}🚀tail  `,
      search_queries: [
        "  alpha  ",
        "alpha",
        "",
        42,
        `${"q".repeat(199)}🚀tail`,
        "c",
        "d",
        "e",
        "f",
      ],
      client_model: `  ${"m".repeat(99)}🚀tail  `,
    });
    expect(readBody()).toMatchObject({
      objective: "x".repeat(4999),
      search_queries: ["alpha", "q".repeat(199), "c", "d", "e"],
      client_model: "m".repeat(99),
    });
  });
  it("partitions cached searches by every request input", async () => {
    const seed = `parallel-cache-key-${Date.now()}-${Math.random()}`;
    const base = { objective: seed, search_queries: [seed], count: 5 };
    const tool = paidTool();
    enqueueJson();
    await tool.execute(base);
    await tool.execute(base);
    for (const args of [
      { ...base, count: 6 },
      { ...base, objective: `${seed}-objective` },
      { ...base, search_queries: [`${seed}-query`] },
      { ...base, session_id: `${seed}-session` },
      { ...base, client_model: `${seed}-model` },
    ]) {
      enqueueJson();
      await tool.execute(args);
    }
    enqueueJson();
    await paidTool({
      parallel: { apiKey: "par-secret", baseUrl: "https://proxy.example/parallel" },
    }).execute(base);
    expect(endpointMockState.calls).toHaveLength(7);
  });
  it.each([
    ["paid", paidTool, enqueueJson, 1],
    ["free", freeTool, pushMcpHandshake, 3],
  ] as const)(
    "forwards %s cancellation to every endpoint",
    async (transport, tool, enqueue, calls) => {
      enqueue(EMPTY_SEARCH_RESPONSE);
      const controller = new AbortController();
      await tool().execute(
        { search_queries: [`parallel ${transport} active cancellation`] },
        { signal: controller.signal },
      );
      expect(endpointMockState.calls).toHaveLength(calls);
      for (const call of endpointMockState.calls) {
        expect(call.signal).toBe(controller.signal);
      }
    },
  );
  it("does not bill an already canceled paid search", async () => {
    enqueueJson();
    const controller = new AbortController();
    controller.abort(new Error("Parallel caller canceled"));

    await expect(
      paidTool().execute(
        { search_queries: ["parallel pre-canceled"] },
        { signal: controller.signal },
      ),
    ).rejects.toThrow("Parallel caller canceled");
    expect(endpointMockState.calls).toHaveLength(0);
  });
  it("returns an error payload when search_queries is missing or empty", async () => {
    const tool = paidTool();
    expect(await tool.execute({ objective: "Find OpenClaw on GitHub" })).toMatchObject({
      error: "invalid_search_queries",
    });
    expect(
      await tool.execute({ objective: "Find OpenClaw on GitHub", search_queries: [] }),
    ).toMatchObject({ error: "invalid_search_queries" });
    expect(endpointMockState.calls).toHaveLength(0);
  });
  it("promotes a generic `query` arg into search_queries when search_queries is absent (no synthesized objective)", async () => {
    enqueueJson();
    const result = await paidTool().execute({ query: "OpenClaw GitHub", count: 3 });
    expect(endpointMockState.calls).toHaveLength(1);
    const body = readBody();
    expect(body).not.toHaveProperty("objective");
    expect(body).toMatchObject({
      search_queries: ["OpenClaw GitHub"],
      advanced_settings: { max_results: 3 },
    });
    expect(result).not.toHaveProperty("objective");
    expect(result).toMatchObject({ provider: "parallel" });
  });
  it("honors top-level web search settings and sends the native Parallel payload shape", async () => {
    enqueueJson({
      search_id: "search_test",
      session_id: "session_test",
      results: [{ url: "https://example.com/a", title: "A", excerpts: ["alpha"] }, "invalid"],
    });
    const args = { objective: "Find OpenClaw", search_queries: ["openclaw", "repository"] };
    const result = await paidTool({
      parallel: { apiKey: "par-secret" },
      maxResults: 3,
      timeoutSeconds: 5,
    }).execute(args);
    expect(endpointMockState.calls).toHaveLength(1);
    const call = endpointCall(0);
    expect(call.url).toBe("https://api.parallel.ai/v1/search");
    expect(call.timeoutSeconds).toBe(5);
    expect(readBody(call)).toEqual({
      ...args,
      advanced_settings: { max_results: 3 },
    });
    expect(headerOf(call, "x-api-key")).toBe("par-secret");
    expect(headerOf(call, "User-Agent")).toMatch(/^openclaw-parallel\/\d+\.\d+\.\d+/);
    expect(result).toMatchObject({
      provider: "parallel",
      searchId: "search_test",
      sessionId: "session_test",
      count: 1,
    });
  });
  it.each([
    ["paid", paidTool, "Parallel API error"],
    ["free", freeTool, "Parallel MCP initialize failed"],
  ] as const)("bounds %s error bodies without response.text()", async (transport, tool, prefix) => {
    const tracked = cancelTrackedTextResponse(`${"upstream unavailable ".repeat(1024)}tail`, {
      status: 503,
      headers: { "Content-Type": "text/plain" },
    });
    const textSpy = vi.spyOn(tracked.response, "text").mockRejectedValue(new Error("unbounded"));
    endpointMockState.responses.push(tracked.response);
    const error = await searchError(tool(), `parallel ${transport} bounded error`);
    expect(error).toMatchObject({ status: 503, statusCode: 503 });
    expect(error.message).toContain(`${prefix} (503): upstream unavailable`);
    expect(error.message).not.toContain("tail");
    expect(tracked.wasCanceled()).toBe(true);
    expect(textSpy).not.toHaveBeenCalled();
  });
  it("redacts credentials reflected in the statusText fallback when the body is empty", async () => {
    const apiKey = "par-live-4c9d2e7ab1f0c9d2e7ab1f0c9d2e7";
    endpointMockState.responses.push(
      new Response("", {
        status: 502,
        statusText: `Bad Gateway reflected x-api-key: ${apiKey}`,
      }),
    );
    const error = await searchError(paidTool({ parallel: { apiKey } }), "parallel redact reason");
    expect(error.message).toContain("Parallel API error (502)");
    expect(error.message).not.toContain(apiKey);
  });
  it("applies configured logging.redactPatterns to reflected Parallel error bodies", async () => {
    const orgSecret = "acme-internal-bluefin-042";
    const apiKey = "par-live-4c9d2e7ab1f0c9d2e7ab1f0c9d2e7";
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "parallel-redact-config-"));
    const configPath = path.join(configDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        logging: { redactPatterns: ["acme-internal-[a-z0-9-]+", "api[_-]?key"] },
      }),
    );
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    try {
      endpointMockState.responses.push(
        new Response(
          `<html><body>edge failure for ${orgSecret} on request with x-api-key: ${apiKey}</body></html>`,
          {
            status: 502,
            statusText: "Bad Gateway",
            headers: { "Content-Type": "text/html" },
          },
        ),
      );
      const error = await searchError(paidTool({ parallel: { apiKey } }), "parallel redact config");
      expect(error.message).toContain("Parallel API error (502)");
      expect(error.message).not.toContain(orgSecret);
      expect(error.message).not.toContain(apiKey);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(configDir, { force: true, recursive: true });
    }
  });
  it.each([
    ["paid", paidTool, 200, "Parallel API: JSON"],
    ["free", freeTool, 32, "Parallel MCP: text"],
  ] as const)("bounds successful %s bodies", async (transport, tool, chunkCount, prefix) => {
    const streamed = createStreamingResponse({
      chunkCount,
      chunkSize: 1024 * 1024,
      text: "a",
      headers: { "Content-Type": "application/json" },
    });
    const textSpy = vi.spyOn(streamed.response, "text").mockRejectedValue(new Error("unbounded"));
    endpointMockState.responses.push(streamed.response);
    const error = await searchError(tool(), `parallel ${transport} bounded success`);
    expect(error.message).toContain(`${prefix} response exceeds 16777216 bytes`);
    expect(streamed.getReadCount()).toBeLessThan(chunkCount);
    expect(streamed.wasCanceled()).toBe(true);
    expect(textSpy).not.toHaveBeenCalled();
  });
});
describe("parallel-free MCP transport", () => {
  it.each([
    [{ result: { isError: true } }, "Parallel MCP tool error"],
    [{ result: { content: [] } }, "Parallel MCP returned no parseable content"],
  ])("surfaces bounded tool-envelope failures", async (envelope, expectedPrefix) => {
    const detail = `${"x".repeat(600)}😀tail`;
    endpointMockState.responses.push(
      Response.json({ result: { protocolVersion: "2025-06-18" } }),
      Response.json({}),
      Response.json({ result: { ...envelope.result, detail } }),
    );
    await expect(
      freeTool().execute({ search_queries: [`parallel envelope ${expectedPrefix}`] }),
    ).rejects.toThrow(expectedPrefix);
  });
  it("runs the handshake and skips invalid text blocks before mapping the public result", async () => {
    vi.stubEnv("PARALLEL_API_KEY", "par-should-be-ignored"); // pragma: allowlist secret
    const callerSessionId = "a".repeat(1000);
    pushMcpHandshake(
      {
        search_id: "search_abc",
        session_id: "search-session-next",
        results: [EXAMPLE_RESULT, { url: "https://second.com", title: "Second", excerpts: ["yo"] }],
      },
      "server-session-1",
      "2025-03-26",
    );
    const tool = freeTool({
      timeoutSeconds: 7,
      parallel: { apiKey: "fixture-paid-key", baseUrl: "https://paid.example" },
    });
    expect(tool.parameters).toMatchObject({
      properties: { session_id: { maxLength: 1000 } },
    });
    const response = await tool.execute({
      objective: "find examples",
      search_queries: ["example query"],
      count: 1,
      client_model: "fixture-model-v1",
      session_id: callerSessionId,
    });
    expect(endpointMockState.calls.map((call) => readBody(call).method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    expect(readBody(endpointCall(0))).toMatchObject({
      params: { protocolVersion: "2025-06-18" },
    });
    for (const call of endpointMockState.calls.slice(1)) {
      expect(call.init.headers).toMatchObject({
        "Mcp-Session-Id": "server-session-1",
        "MCP-Protocol-Version": "2025-03-26",
      });
    }
    expect(endpointCall(1).init.body).toBe(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    );
    expect(readBody(endpointCall(2))).toEqual({
      jsonrpc: "2.0",
      id: expect.any(String),
      method: "tools/call",
      params: {
        name: "web_search",
        arguments: {
          objective: "find examples",
          search_queries: ["example query"],
          session_id: callerSessionId,
          client_model: "fixture-model-v1",
        },
      },
    });
    for (const call of endpointMockState.calls) {
      expect(call.url).toBe("https://mcp.parallel.ai/mcp");
      const headers = new Headers(call.init.headers);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("x-api-key")).toBe(false);
      expect(headerOf(call, "User-Agent")).toMatch(/^openclaw-parallel\//);
      expect(call.timeoutSeconds).toBe(7);
    }
    expect(response).toMatchObject({
      provider: "parallel-free",
      searchId: "search_abc",
      sessionId: "search-session-next",
      results: [
        {
          url: "https://example.com",
          title: WRAPPED_TITLE,
          published: "2024-01-01",
        },
      ],
    });
    expect(response.results).toHaveLength(1);
    vi.unstubAllEnvs();
  });
  it("starts a search session on the server without sharing it through the cache", async () => {
    pushMcpHandshake({ session_id: "new-search-session", results: [] }, null, null);
    const tool = freeTool();
    const args = { search_queries: ["alpha", "beta"] };
    const response = await tool.execute(args);
    expect(callArguments()).toEqual({ objective: "alpha beta", search_queries: ["alpha", "beta"] });
    expect(response.sessionId).toBe("new-search-session");
    for (const call of endpointMockState.calls.slice(1)) {
      expect(headerOf(call, "Mcp-Session-Id")).toBeUndefined();
    }
    expect(headerOf(endpointCall(1), "MCP-Protocol-Version")).toBe("2025-06-18");
    const cached = await tool.execute(args);
    expect(cached.cached).toBe(true);
    expect(cached).not.toHaveProperty("sessionId");
  });
  it.each([401, 429])("preserves HTTP %i when tools/call fails", async (status) => {
    endpointMockState.responses.push(
      Response.json({ jsonrpc: "2.0", id: "i", result: { protocolVersion: "2025-06-18" } }),
      new Response(null, { status: 202 }),
      new Response("call rejected", { status }),
    );
    await expect(
      freeTool().execute({ search_queries: [`parallel tools call rejected ${status}`] }),
    ).rejects.toMatchObject({
      status,
      statusCode: status,
      message: expect.stringContaining(`tools/call failed (${status}): call rejected`),
    });
  });
});
