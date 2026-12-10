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

it("returns and caches results from the anonymous MCP endpoint", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch");
  fetchMock
    .mockResolvedValueOnce(
      new Response(
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}\n\n',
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
    )
    .mockResolvedValueOnce(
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
  const args = { query: "anonymous Exa fixture", count: 1 };
  const result = await tool.execute(args);
  expect(result).toMatchObject({
    provider: "exa-free",
    count: 1,
    results: [{ url: "https://example.com/source" }],
  });
  expect(await tool.execute(args)).toMatchObject({ cached: true });
  expect(fetchMock).toHaveBeenCalledTimes(4);
  for (const [index, [url, init]] of fetchMock.mock.calls.entries()) {
    expect(url).toBe("https://mcp.exa.ai/mcp?tools=web_search_advanced_exa");
    const headers = new Headers(init?.headers);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.has("x-api-key")).toBe(false);
    expect(headers.get("Mcp-Session-Id")).toBe(index ? "fixture-session" : null);
  }
  const body = fetchMock.mock.calls[3]?.[1]?.body;
  if (typeof body !== "string") {
    throw new Error("Expected a serialized MCP request");
  }
  expect(JSON.parse(body)).toMatchObject({
    method: "tools/call",
    params: { arguments: { query: args.query, numResults: 1, enableHighlights: true } },
  });
});

it.each([
  [403, "requires a direct IPv4 connection"],
  [429, "has reached its usage limit"],
])("reports HTTP %s without attempting another search", async (code, message) => {
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: code }));
  await expect(requireTool().execute({ query: "anonymous Exa error" })).rejects.toThrow(message);
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("reports unsupported search options before contacting Exa", async () => {
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 500 }));
  await expect(
    requireTool().execute({ query: "anonymous Exa", category: "people" }),
  ).resolves.toMatchObject({ error: "unsupported_parameter" });
  expect(fetchMock).not.toHaveBeenCalled();
});
