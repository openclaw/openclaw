import { afterEach, expect, it, vi } from "vitest";
import { createExaFreeWebSearchProvider } from "../web-search-contract-api.js";

function requireTool(cacheTtlMinutes = 0) {
  const tool = createExaFreeWebSearchProvider().createTool({ searchConfig: { cacheTtlMinutes } });
  if (!tool) {
    throw new Error("Expected the Exa Search (Free) tool");
  }
  return tool;
}

afterEach(() => vi.restoreAllMocks());

function mockMcpHandshake() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected MCP request"))
    .mockResolvedValueOnce(
      new Response(
        'event: message\ndata: {"jsonrpc":"2.0","id":99,"error":{}}\n\n' +
          'data: {"jsonrpc":"2.0","id":1,\r\ndata: "result":{"protocolVersion":"2025-06-18"}}\r\n\r\n',
        { headers: { "Content-Type": "text/event-stream", "Mcp-Session-Id": "fixture-session" } },
      ),
    )
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(
      Response.json({
        jsonrpc: "2.0",
        id: 2,
        result: { tools: [{ name: "web_search_advanced_exa" }] },
      }),
    );
}

it("returns and caches results from the anonymous MCP endpoint", async () => {
  const fetchMock = mockMcpHandshake().mockResolvedValueOnce(
    Response.json({
      jsonrpc: "2.0",
      id: 3,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              results: [
                { url: "https://example.com/source", title: "Source", highlights: ["Excerpt"] },
              ],
            }),
          },
        ],
      },
    }),
  );
  const tool = requireTool(15);
  const args = { query: "anonymous Exa fixture", count: 1, limit: 1 };
  const result = await tool.execute(args);
  expect(result).toMatchObject({
    provider: "exa-free",
    count: 1,
    results: [{ url: "https://example.com/source" }],
  });
  expect(await tool.execute({ query: args.query, limit: 1 })).toMatchObject({ cached: true });
  expect(fetchMock).toHaveBeenCalledTimes(4);
  for (const [index, [url, init]] of fetchMock.mock.calls.entries()) {
    expect(url).toBe("https://mcp.exa.ai/mcp?tools=web_search_advanced_exa");
    const headers = new Headers(init?.headers);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.has("x-api-key")).toBe(false);
    expect(headers.get("User-Agent")).toBe("openclaw-free");
    expect(headers.get("Mcp-Session-Id")).toBe(index ? "fixture-session" : null);
  }
  const initializeBody = fetchMock.mock.calls[0]?.[1]?.body;
  const body = fetchMock.mock.calls[3]?.[1]?.body;
  if (typeof initializeBody !== "string" || typeof body !== "string") {
    throw new Error("Expected a serialized MCP request");
  }
  expect(JSON.parse(initializeBody)).toMatchObject({
    method: "initialize",
    params: { clientInfo: { name: "openclaw-free" } },
  });
  expect(JSON.parse(body)).toMatchObject({
    method: "tools/call",
    params: { arguments: { query: args.query, numResults: 1, enableHighlights: true } },
  });
});

it("reads an MCP reply framed with carriage returns", async () => {
  const result = { content: [{ type: "text", text: '{"results":[]}' }] };
  const reply = JSON.stringify({ jsonrpc: "2.0", id: 3, result });
  mockMcpHandshake().mockResolvedValueOnce(
    new Response(`event: message\rdata: ${reply}\r\r`, {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  await expect(requireTool().execute({ query: "CR-only event" })).resolves.toMatchObject({
    provider: "exa-free",
    count: 0,
  });
});

it.each([
  ["missing request ID", { jsonrpc: "2.0" }],
  ["wrong request ID", { jsonrpc: "2.0", id: "3" }],
  ["wrong protocol version", { jsonrpc: "1.0", id: 3 }],
] as const)("rejects a response with the %s", async (_label, envelope) => {
  mockMcpHandshake().mockResolvedValueOnce(
    Response.json({
      ...envelope,
      result: { content: [{ type: "text", text: '{"results":[]}' }] },
    }),
  );
  await expect(requireTool().execute({ query: "strict response" })).resolves.toMatchObject({
    error: "exa_free_invalid_response",
  });
});

it.each([
  ["tool error", { isError: true, content: [{ type: "text", text: "private details" }] }],
  ["unparseable result", { content: [{ type: "text", text: "private details" }] }],
] as const)(
  "offers recovery without exposing upstream details for a %s",
  async (_label, result) => {
    mockMcpHandshake().mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 3, result }));
    const response = await requireTool().execute({ query: "unusable search" });
    expect(response).toMatchObject({
      error: "exa_free_invalid_response",
      message: expect.stringContaining("Try again later or select Exa Search with an API key"),
    });
    expect(JSON.stringify(response)).not.toContain("private details");
  },
);

it("reports anonymous quota errors inside a successful MCP HTTP response", async () => {
  const fetchMock = mockMcpHandshake().mockResolvedValueOnce(
    Response.json({
      jsonrpc: "2.0",
      id: 3,
      result: {
        isError: true,
        _meta: { "ai.exa/rateLimited": true },
        content: [{ type: "text", text: "Upstream quota error." }],
      },
    }),
  );
  await expect(requireTool().execute({ query: "anonymous Exa quota" })).resolves.toMatchObject({
    error: "exa_free_rate_limited",
    statusCode: 429,
    message: expect.stringContaining("select Exa Search with an API key"),
  });
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it.each([
  [403, "exa_free_network_restricted", "requires a direct IPv4 connection"],
  [429, "exa_free_rate_limited", "has reached its usage limit"],
])("reports HTTP %s without attempting another search", async (code, error, message) => {
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: code }));
  await expect(requireTool().execute({ query: "anonymous Exa error" })).resolves.toMatchObject({
    error,
    statusCode: code,
    message: expect.stringContaining(message),
  });
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("reports unsupported search options before contacting Exa", async () => {
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 500 }));
  await expect(
    requireTool().execute({ query: "anonymous Exa", freshness: "week" }),
  ).resolves.toMatchObject({ error: "unsupported_parameter" });
  expect(fetchMock).not.toHaveBeenCalled();
});
